// Test af svarvejen og af hvordan en accepteret kamp rykker point.
//
// Botten kvitterer på en slash-kommando med det samme og leverer først svaret
// bagefter. Det er dér det gik galt før: tog arbejdet mere end 3 sekunder,
// kasserede Discord svaret, mens databasen allerede var skrevet — kampen var
// afgjort uden at nogen kunne se det. Testen låser de to ting fast der gør
// leveringen rigtig: at svaret rammer den rigtige Discord-endpoint, og at
// ephemeral-flaget ikke slipper med over i en redigering, hvor det ikke kan
// bruges til noget.
//
//   node test/reply.mjs

import {
    sendReply, buildRatingUpdate, EPHEMERAL_COMMANDS,
    teamPairKey, normalizeTeamName, teamHeading,
    makePercentileLookup, formatPercentileShort, formatRngdleHistory, rngdleHistoryPage,
    recordsForDay, formatRngdleDayResult, fitRngdleAnnouncement,
    getRngdleSeasonStarts, rngdleSeasonAt, rngdleSeasonFilter, pickRngdleSeason, formatRngdleDayTitle,
    seasonAt, countRandomTeams, formatRandomTeams, resolvedUser,
    computeTeamStats, formatTeamStats, formatPlayerTeamStats, teamStatsScope, seasonGameIdFilter,
    helpMessage, betTeamChoices, betMatchChoices, resultScoreChoices, commandErrorReply
} from '../src/index.js';

const failures = [];

function check(label, actual, expected) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a !== e) failures.push(`${label}\n     forventet ${e}\n     fik       ${a}`);
}

// Fanger kaldene til Discord i stedet for at sende dem.
async function deliver(commandName, reply) {
    const real = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({
            method: init.method,
            path: new URL(url).pathname.slice('/api/v10/webhooks/app-1/tok-1'.length) || '/',
            body: init.body ? JSON.parse(init.body) : null
        });
        return new Response(null, { status: 204 });
    };
    try {
        await sendReply({ application_id: 'app-1', token: 'tok-1', data: { name: commandName } }, reply);
    } finally {
        globalThis.fetch = real;
    }
    return calls;
}

// --- Levering ---

// Et offentligt svar på en offentlig kommando: kvitteringen bliver bare til svaret.
{
    const calls = await deliver('result', { content: 'Result reported' });
    check('offentligt svar redigerer kvitteringen', calls.map(c => c.method), ['PATCH']);
    check('offentligt svar rammer @original', calls[0].path, '/messages/@original');
    check('offentligt svar sender indholdet', calls[0].body, { content: 'Result reported' });
}

// Et ephemeral svar på en ephemeral kommando: også bare en redigering — men
// flaget må ikke med. Det blev sat på kvitteringen, og en redigering kan ikke
// ændre synligheden.
{
    const calls = await deliver('bet', { content: '💰 You bet on Team 1', flags: 64 });
    check('ephemeral svar redigerer kvitteringen', calls.map(c => c.method), ['PATCH']);
    check('flaget følger ikke med i redigeringen', calls[0].body, { content: '💰 You bet on Team 1' });
}

// /roll er offentlig i det almindelige tilfælde, men "du har allerede rullet i
// dag" skal kun rulleren se. Synligheden kan ikke ændres bagefter, så svaret
// sendes som en followup, og den offentlige kvittering fjernes. Kvitteringen
// skal være besvaret inden followuppen, ellers redigerer Discord kvitteringen
// i stedet for at lave en ny besked.
{
    const calls = await deliver('roll', { content: 'You already rolled today.', flags: 64 });
    check('ephemeral svar på offentlig kommando bliver en followup',
        calls.map(c => c.method), ['PATCH', 'POST', 'DELETE']);
    check('kvitteringen besvares med en pladsholder før followuppen',
        [calls[0].path, calls[0].body], ['/messages/@original', { content: '…' }]);
    check('followuppen sendes før kvitteringen fjernes', calls[1].path, '/');
    check('followuppen beholder flaget',
        calls[1].body, { content: 'You already rolled today.', flags: 64 });
    check('kvitteringen fjernes', calls[2].path, '/messages/@original');
}

// Samme vej den anden vej: et offentligt svar på en altid-ephemeral kommando.
{
    const calls = await deliver('bet', { content: 'Public after all' });
    check('offentligt svar på ephemeral kommando bliver en followup',
        calls.map(c => c.method), ['PATCH', 'POST', 'DELETE']);
    check('den offentlige followup har intet flag', calls[1].body, { content: 'Public after all' });
}

check('/roll står ikke som altid-ephemeral', EPHEMERAL_COMMANDS.has('roll'), false);
check('/bet står som altid-ephemeral', EPHEMERAL_COMMANDS.has('bet'), true);

// --- Pointtildeling ---

// $inc frem for $set: to kampe der afregnes samtidig må ikke kunne overskrive
// hinandens point.
check('sejr: point op, sejrsstime op, nederlagsstime nulstilles',
    buildRatingUpdate('doubleRanking', 16, 1),
    { $inc: { doubleRanking: 16, winningStreak: 1, wins: 1 }, $set: { losingStreak: 0 } });

check('nederlag: point ned, nederlagsstime op, sejrsstime nulstilles',
    buildRatingUpdate('singleRanking', -16, 0),
    { $inc: { singleRanking: -16, losingStreak: 1, loses: 1 }, $set: { winningStreak: 0 } });

check('uafgjort rykker kun pointene',
    buildRatingUpdate('doubleRanking', 3, 0.5),
    { $inc: { doubleRanking: 3 } });

// --- Holdnavne ---

// Et hold er de to spillere, ikke en rækkefølge. Slog nøglen fejl her, ville
// makkerparret få ét navn når den ene skrev kommandoen og et andet når den anden
// gjorde.
check('makkerparret er det samme uanset rækkefølgen',
    teamPairKey('222', '111'), teamPairKey('111', '222'));

// Navnet står midt i en offentlig besked. Kan det pinge eller bryde markdown,
// kan et holdnavn bruges til at rode med alt det botten skriver.
check('mentions afvises', !!normalizeTeamName('@everyone lol').error, true);
check('markdown afvises', !!normalizeTeamName('**bold**').error, true);
check('for kort afvises', !!normalizeTeamName(' a ').error, true);
check('for langt afvises', !!normalizeTeamName('a'.repeat(41)).error, true);
check('manglende navn afvises', !!normalizeTeamName(undefined).error, true);

// Linjeskift ville trække holdlinjen fra hinanden i kampbeskeden.
check('whitespace koges ned til ét mellemrum',
    normalizeTeamName('  Nordic \n  Chaos '), { name: 'Nordic Chaos', nameKey: 'nordic chaos' });

// Nummeret er det /result og /bet peger på, så det skal stå der uanset om holdet
// har et navn eller ej.
check('nummeret bliver stående foran navnet',
    teamHeading(1, 'Nordic Chaos'), 'Team 1 — Nordic Chaos');
check('et hold uden navn står med sit nummer alene',
    teamHeading(2, null), 'Team 2');

// --- RNGdle-historik ---

// Percentilen i historikken regnes lokalt ud af kanalens EP-fordeling i stedet
// for med tre tællinger pr. rul. Regnestykket SKAL være det samme som
// getRollPercentile laver i databasen: begge sider tælles ærligt hver for sig,
// og rullet tæller sig selv med. Fire rul med EP 0, 10, 10 og 100.
{
    const at = makePercentileLookup([
        { _id: 0, count: 1 }, { _id: 10, count: 2 }, { _id: 100, count: 1 }
    ]);

    check('det bedste rul er top 25% (1 af 4 er mindst så højt)',
        at(100), { topPercent: 25, bottomPercent: 100, total: 4 });
    check('det dårligste rul er bund 25%',
        at(0), { topPercent: 100, bottomPercent: 25, total: 4 });
    // Delte pladser tæller med på BEGGE sider: begge tiere er "mindst så høje"
    // som hinanden og "mindst så lave" som hinanden.
    check('delt EP tæller med på begge sider',
        at(10), { topPercent: 75, bottomPercent: 75, total: 4 });
}

// Uden rul i kanalen er der ingen percentil at vise — og ingen division med nul.
check('tom fordeling giver ingen percentil', makePercentileLookup([])(0), null);

// Samme valg af side som den store percentillinje på /roll: vis den side rullet
// hører til, så et bundrul ikke står som "top 88%".
check('høj percentil vises som top', formatPercentileShort({ topPercent: 3, bottomPercent: 98 }), 'top 3.0%');
check('lav percentil vises som bund', formatPercentileShort({ topPercent: 98, bottomPercent: 3 }), 'bottom 3.0%');
check('uafgjort falder ud til top', formatPercentileShort({ topPercent: 50, bottomPercent: 50 }), 'top 50%');
check('manglende percentil giver ingen tekst', formatPercentileShort(null), null);

function historyRoll(dateKey, number, ep, tier, percentile) {
    return { dateKey, number, ep, tier, percentile };
}

// Nyeste rul først, og hver linje bærer sin egen percentil.
{
    const text = formatRngdleHistory({
        name: 'Hannibal',
        totalEp: 30000,
        rolls: [
            historyRoll('2025-09-08', 777777, 25000, 'epic', { topPercent: 2, bottomPercent: 99 }),
            historyRoll('2025-09-07', 481902, 5000, 'trash', { topPercent: 97, bottomPercent: 4 })
        ]
    });

    // Tusindtalsseparatoren følger maskinens locale, ligesom resten af botten,
    // så forventningen formateres på samme måde i stedet for at være hardcodet.
    const ep = n => n.toLocaleString();
    check('historikken har overskrift, opsummering, streg og én linje pr. rul',
        text.split('\n'), [
            '📜 **RNGdle history — Hannibal** 📜',
            `🎲 2 rolls · 💰 **${ep(30000)} EP** · ⌀ ${ep(15000)} EP per roll`,
            '--------------------------------------',
            `2025-09-08 — 🎲 **777777** 🟣 **${ep(25000)} EP** (top 2.0%)`,
            `2025-09-07 — 🎲 **481902** 🗑️ **${ep(5000)} EP** (bottom 4.0%)`
        ]);
}

// En Discord-besked kan højst rumme 2000 tegn, så en lang historik vises 15 rul
// ad gangen med knapper til at bladre.
{
    const many = Array.from({ length: 20 }, (_, i) =>
        historyRoll(`2025-09-${String(i + 1).padStart(2, '0')}`, i, 100, 'common', null));
    const history = { name: 'Hannibal', totalEp: 2000, rolls: many };
    const ids = page => page.components[0].components.map(b => b.custom_id);
    const disabled = page => page.components[0].components.map(b => b.disabled);

    const first = rngdleHistoryPage(history, '42', 0);
    const firstLines = first.content.split('\n');
    // 2 linjer overskrift + 1 streg + 15 rul.
    check('første side har 15 rul', firstLines.length, 18);
    check('første side starter med det nyeste rul', firstLines[3].startsWith('2025-09-01'), true);
    check('opsummeringen siger hvilken side', firstLines[1].endsWith('· page 1/2'), true);
    check('første side kan kun bladre frem', disabled(first), [true, false]);
    check('knapperne bærer spiller og side', ids(first), ['rngdle_history:42:-1', 'rngdle_history:42:1']);

    const last = rngdleHistoryPage(history, '42', 1);
    const lastLines = last.content.split('\n');
    check('sidste side har resten', lastLines.length, 8);
    check('sidste side fortsætter hvor første slap', lastLines[3].startsWith('2025-09-16'), true);
    check('sidste side kan kun bladre tilbage', disabled(last), [false, true]);

    check('en side bag historikken viser den sidste', rngdleHistoryPage(history, '42', 7).content, last.content);

    const short = rngdleHistoryPage({ ...history, rolls: many.slice(0, 15) }, '42', 0);
    check('én side har ingen knapper', short.components, []);
    check('én side nævner ikke sider', short.content.includes('page'), false);
}

check('/roll-history står som altid-ephemeral', EPHEMERAL_COMMANDS.has('roll-history'), true);

// --- RNGdle-dagsresultat ---

function dayRoll(playerId, number, ep, tier, minute) {
    return { playerId, number, ep, tier, rolledAt: new Date(Date.UTC(2025, 8, 9, 10, minute)) };
}

// Rekorderne skal falde ud som ved selve rullet: hvert rul måles mod alt der lå
// før det. Kanalens rekord før dagen er 20.000/500; Anna har 8.000/2.000, Bo
// 3.000/1.000, Carl har aldrig rullet.
{
    const before = {
        globalMax: 20000, globalMin: 500,
        personal: new Map([
            ['anna', { max: 8000, min: 2000 }],
            ['bo', { max: 3000, min: 1000 }]
        ])
    };
    const todays = [
        dayRoll('bo', 111, 25000, 'anomaly', 30),   // slår kanalens rekord, men efter Anna
        dayRoll('anna', 222, 21000, 'epic', 10),      // slår kanalens rekord først
        dayRoll('carl', 333, 600, 'trash', 20),       // første rul nogensinde -> ingen rekord
        dayRoll('dan', 444, 4000, 'rare', 40)
    ];
    const records = recordsForDay(todays, before).map(r => `${r.roll.playerId}:${r.record.scope}:${r.record.kind}`);
    check('dagens rekorder tælles i rullerækkefølge og den globale rekord løber med',
        records, ['anna:global:high', 'bo:global:high']);

    // Rammer rullet under den løbende rekord, er det højst en personlig rekord.
    const later = recordsForDay([dayRoll('anna', 222, 21000, 'epic', 10), dayRoll('bo', 111, 20500, 'epic', 30)], before)
        .map(r => `${r.roll.playerId}:${r.record.scope}:${r.record.kind}`);
    check('et rul der slår den gamle men ikke dagens rekord er kun personlig',
        later, ['anna:global:high', 'bo:personal:high']);

    check('en tangering er ikke en rekord',
        recordsForDay([dayRoll('anna', 1, 8000, 'rare', 1), dayRoll('bo', 2, 1000, 'common', 2)], before), []);
    check('personlig bund fanges', recordsForDay([dayRoll('bo', 2, 900, 'common', 2)], before)
        .map(r => `${r.record.scope}:${r.record.kind}`), ['personal:low']);
}

// Uden rul før dagen er intet en rekord — det allerførste felt er trivielt både
// højest og lavest.
check('ingen tidligere rul giver ingen rekorder', recordsForDay([dayRoll('anna', 1, 5, 'trash', 1)], null), []);

// Podiet viser kun de tre bedste med percentil, og rekorderne står som egen sektion.
{
    const todays = [
        dayRoll('dan', 444, 4000, 'rare', 40),
        dayRoll('anna', 222, 21000, 'epic', 10),
        dayRoll('carl', 333, 100, 'trash', 20),
        dayRoll('bo', 111, 25000, 'anomaly', 30)
    ];
    const at = ep => ({ topPercent: ep >= 21000 ? 2 : 60, bottomPercent: ep >= 21000 ? 99 : 41 });
    const records = [{ roll: todays[3], record: { scope: 'global', kind: 'high' } }];
    const sections = formatRngdleDayResult(todays, at, records);
    const ep = n => n.toLocaleString();

    check('podiet er de tre bedste, bedst først, med percentil', sections[0].split('\n'), [
        '🏆 **Top rolls today**',
        `🥇 <@bo> — 🎲 **111** 🟠 **${ep(25000)} EP** (top 2.0% of all rolls)`,
        `🥈 <@anna> — 🎲 **222** 🟣 **${ep(21000)} EP** (top 2.0% of all rolls)`,
        `🥉 <@dan> — 🎲 **444** 🔵 **${ep(4000)} EP** (bottom 41% of all rolls)`
    ]);
    check('rekorderne står som egen sektion', sections[1],
        '<@bo> 👑 set a **NEW ALL-TIME HIGH** — nobody here has ever rolled better!');
    check('uden rekorder er der kun podiet', formatRngdleDayResult(todays, () => null, []).length, 1);
    check('uden percentil står linjen uden parentes',
        formatRngdleDayResult([todays[2]], () => null, [])[0].split('\n')[1], '🥇 <@carl> — 🎲 **333** 🗑️ **100 EP**');

    // Rekordlisten er ikke bundet af podiets tre, så den skal have et loft — ellers
    // kan en dag med mange personlige rekorder vælte hele beskeden over 2000 tegn.
    // Globale rekorder skal med før de personlige, og resten tælles i halelinjen.
    const many = [
        ...['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((id, i) =>
            ({ roll: dayRoll(id, i, 1000 + i, 'rare', i), record: { scope: 'personal', kind: 'high' } })),
        { roll: dayRoll('g1', 7, 30000, 'anomaly', 7), record: { scope: 'global', kind: 'high' } }
    ];
    const capped = formatRngdleDayResult(todays, () => null, many)[1].split('\n');
    check('rekordsektionen skæres af med global rekord først og en halelinje', capped, [
        '<@g1> 👑 set a **NEW ALL-TIME HIGH** — nobody here has ever rolled better!',
        '<@p1> 🎉 set a **new personal record** — their best roll ever!',
        '<@p2> 🎉 set a **new personal record** — their best roll ever!',
        '<@p3> 🎉 set a **new personal record** — their best roll ever!',
        '<@p4> 🎉 set a **new personal record** — their best roll ever!',
        '…and 2 more records'
    ]);
    check('præcis ved loftet er der ingen halelinje',
        formatRngdleDayResult(todays, () => null, many.slice(0, 5))[1].split('\n').length, 5);
}

// Per-sektions-lofterne garanterer ikke noget, for sektionerne kender ikke
// hinandens størrelse. Den samlede besked måles derfor til sidst, og stillingen
// skæres nedefra indtil den passer. Værste realistiske dag: 20 spillere med lange
// navne, seks rekorder, sæsonsummer på syv cifre og en fyldt stilling.
{
    const length = s => [...s].length;
    const id = i => `${100000000000000000n + BigInt(i)}`;
    const scenario = n => {
        const ids = Array.from({ length: n }, (_, i) => id(i));
        const todays = ids.map((pid, i) => dayRoll(pid, 1000000 + i, 30000 - i * 10, 'anomaly', i % 60));
        const at = () => ({ topPercent: 0.5, bottomPercent: 99.5 });
        const records = ids.slice(0, 6).map((pid, i) =>
            ({ roll: todays[i], record: { scope: i === 0 ? 'global' : 'personal', kind: 'high' } }));
        const standings = ids.map((pid, i) => ({
            _id: pid, name: `Spillernavn-nummer-${String(i).padStart(4, '0')}`,
            totalEp: 2500000 - i * 1000, days: 120, wins: Math.max(0, 20 - i), best: 1250000
        }));
        const sections = [
            `🎲 **RNGdle Result of the Day** 🎲`,
            ...formatRngdleDayResult(todays, at, records)
        ];
        return { standings, sections };
    };
    const lastSection = content => content.split('\n\n').at(-1).split('\n');

    const { standings, sections } = scenario(20);
    const content = fitRngdleAnnouncement(sections, standings, 'season 2');
    check('den samlede besked holder sig under Discords grænse', length(content) <= 2000, true);
    check('der er ingen deltagerliste', content.includes('Participants today'), false);

    // Med en lavere grænse skæres stillingen nedefra.
    const limit = length(fitRngdleAnnouncement(sections, standings, 'season 2', 100000)) - 200;
    const cut = fitRngdleAnnouncement(sections, standings, 'season 2', limit);
    const board = lastSection(cut);
    check('den skårne besked holder sig under grænsen', length(cut) <= limit, true);
    check('stillingen er stadig med, skåret nedefra', board[0], '🏅 **RNGdle leaderboard — season 2** 🏅');
    check('den bedste står øverst', board[2].startsWith('🥇Spillernavn-nummer-0000'), true);
    check('halelinjen tæller de skårne', board.at(-1), `…and ${20 - (board.length - 3)} more`);
    check('der blev rent faktisk skåret', board.length - 3 < 15, true);
    check('én række mere ville ikke have passet',
        length(fitRngdleAnnouncement(sections, standings, 'season 2', limit + 1000)) > limit, true);

    // Er der plads, vises stillingen som altid — loftet på 15 og en halelinje.
    const roomy = fitRngdleAnnouncement(sections.slice(0, 2), standings, 'season 2');
    check('med plads nok skæres intet ud over det faste loft', lastSection(roomy).length, 2 + 15 + 1);

    // Selv en dag med 100 spillere holder sig under grænsen.
    const big = scenario(100);
    check('100 spillere holder sig under grænsen', length(fitRngdleAnnouncement(big.sections, big.standings, 'season 2')) <= 2000, true);

    // Kan ikke én række få plads, udgår stillingen, og sektionerne falder bagfra.
    const tight = fitRngdleAnnouncement(sections, standings, 'season 2', length(sections.slice(0, 2).join('\n\n')) + 5);
    check('uden plads til stillingen står podiet tilbage', tight, sections.slice(0, 2).join('\n\n'));
    check('uden stilling falder vi tilbage til sektionerne', fitRngdleAnnouncement(sections, [], 'season 2', 100000), sections.join('\n\n'));
}

// --- RNGdle-sæsoner ---

// En sæson er rullene mellem to startdatoer. Nytårsaften hører til sæson 1,
// nytårsdag til sæson 2, og rullene selv bliver ikke rørt.
{
    const env = { RNGDLE_SEASON_STARTS: ' 2028-01-01, 2027-01-01 ' };
    const starts = getRngdleSeasonStarts(env);
    check('startdatoerne trimmes og sorteres', starts, ['2027-01-01', '2028-01-01']);
    check('uden startdatoer er der ingen', getRngdleSeasonStarts({}), []);

    check('nytårsaften er stadig sæson 1', rngdleSeasonAt('2026-12-31', starts), 1);
    check('nytårsdag åbner sæson 2', rngdleSeasonAt('2027-01-01', starts), 2);
    check('den sidste startdato åbner den sidste sæson', rngdleSeasonAt('2028-06-01', starts), 3);
    check('uden startdatoer er alt sæson 1', rngdleSeasonAt('2027-01-01', []), 1);

    check('første sæson slutter før den første startdato',
        rngdleSeasonFilter(1, starts), { dateKey: { $lt: '2027-01-01' } });
    check('en sæson i midten har begge grænser',
        rngdleSeasonFilter(2, starts), { dateKey: { $gte: '2027-01-01', $lt: '2028-01-01' } });
    check('den igangværende sæson er åben fremad',
        rngdleSeasonFilter(3, starts), { dateKey: { $gte: '2028-01-01' } });
    check('alle sæsoner filtrerer ikke på dato', rngdleSeasonFilter(null, starts), {});
    check('en enkelt sæson uden startdatoer filtrerer ikke på dato', rngdleSeasonFilter(1, []), {});

    const option = (name, value) => ({ name, value });
    check('uden valg er det den igangværende sæson', pickRngdleSeason(undefined, env, '2027-03-01'), {
        label: 'season 2', during: ' in season 2', ongoing: true,
        filter: { dateKey: { $gte: '2027-01-01', $lt: '2028-01-01' } }
    });
    check('en tidligere sæson kan vælges', pickRngdleSeason([option('season', 1)], env, '2027-03-01'), {
        label: 'season 1', during: ' in season 1', ongoing: false,
        filter: { dateKey: { $lt: '2027-01-01' } }
    });
    check('alle sæsoner kan lægges sammen', pickRngdleSeason([option('all-seasons', true)], env, '2027-03-01'), {
        label: 'all seasons', during: '', ongoing: true, filter: {}
    });
    check('en sæson der ikke er startet endnu findes ikke',
        pickRngdleSeason([option('season', 3)], env, '2027-03-01').error,
        'There is no RNGdle season **3**. The current season is **2**.');
    check('season og all-seasons kan ikke kombineres',
        pickRngdleSeason([option('season', 1), option('all-seasons', true)], env, '2027-03-01').error,
        'Pick either **season** or **all-seasons**, not both.');

    check('en almindelig dag har kun overskriften',
        formatRngdleDayTitle('2027-01-02', starts), '🎲 **RNGdle Result of the Day** 🎲');
    check('sæsonens første dag siger at stillingen er startet forfra', formatRngdleDayTitle('2027-01-01', starts).split('\n'), [
        '🎲 **RNGdle Result of the Day** 🎲',
        '🏁 **Season 2 starts today** — everyone is back at 0 EP. See how season 1 ended with **/roll-ranking season:1**.'
    ]);
}

// Tilfældige hold: parret tælles uanset rækkefølge og uanset hvilket hold det
// stod på, og en kamp hører til sæsonen der var i gang da den blev oprettet.
{
    const game = (a, b, c, d) => ({
        playerId1: a, playerName1: a.toUpperCase(), playerId2: b, playerName2: b.toUpperCase(),
        playerId3: c, playerName3: c.toUpperCase(), playerId4: d, playerName4: d.toUpperCase()
    });
    const pairs = countRandomTeams([game('a', 'b', 'c', 'd'), game('b', 'a', 'd', 'c'), game('c', 'd', 'a', 'b'), game('a', 'c', 'b', 'd')]);
    const counts = Object.fromEntries(pairs.map(p => [p.players.map(pl => pl.playerId).sort().join(''), p.count]));
    check('et par tælles uanset rækkefølge og hold', counts, { ab: 3, cd: 3, ac: 1, bd: 1 });
    check('flest først', pairs.map(p => p.count), [3, 3, 1, 1]);

    const ends = [{ seasonId: 1, endedAt: new Date('2026-03-01') }, { seasonId: 2, endedAt: new Date('2026-06-01') }];
    check('før første arkivering er sæson 1', seasonAt(new Date('2026-01-15'), ends), 1);
    check('mellem to arkiveringer', seasonAt(new Date('2026-04-15'), ends), 2);
    check('efter sidste arkivering er den igangværende', seasonAt(new Date('2026-09-15'), ends), 3);
    check('uden arkiveringer er alt sæson 1', seasonAt(new Date('2026-09-15'), []), 1);

    const live = new Map([['a', 'Alice']]);
    check('nuværende navn foran det gemte, lige antal alfabetisk',
        formatRandomTeams('H', pairs, live).split('\n').slice(2),
        ['**3×** Alice & B', '**3×** C & D', '**1×** Alice & C', '**1×** B & D']);
    check('ingen kampe endnu', formatRandomTeams('H', [], null), 'H\n\nNo random teams have been played yet.');

    const many = Array.from({ length: 200 }, (_, i) => ({
        count: 200 - i, players: [{ playerId: `x${i}`, name: `Spiller-${i}` }, { playerId: `y${i}`, name: `Makker-${i}` }]
    }));
    const fitted = formatRandomTeams('H', many, null);
    check('lang liste holder sig under grænsen', [...fitted].length <= 2000, true);
    check('halelinjen tæller de skårne', /\n…and \d+ more$/.test(fitted), true);
}

// Makkeren i /play-double kommer på ranglisten med det navn Discord sender med
// i data.resolved: nick foran globalt navn foran username.
{
    const interaction = { data: { resolved: {
        users: {
            nick: { id: 'nick', username: 'u1', global_name: 'Global' },
            plain: { id: 'plain', username: 'u2' },
            robot: { id: 'robot', username: 'bot', bot: true }
        },
        members: { nick: { nick: 'Nick' }, plain: {} }
    } } };
    check('nick vinder', resolvedUser(interaction, 'nick'), { bot: false, name: 'Nick' });
    check('uden nick og globalt navn bruges username', resolvedUser(interaction, 'plain'), { bot: false, name: 'u2' });
    check('en bot kendes', resolvedUser(interaction, 'robot').bot, true);
    check('ukendt bruger', resolvedUser(interaction, 'nobody'), null);
}

// --- Holdstatistik ---

// a+b vinder 3 af 4 mod c+d, og a+c taber én mod b+d. Så har a+b en bedre
// sejrsprocent sammen end a og b har med alle deres makkere.
{
    const double = (t1, t2, team1Score) => ({
        playerId1: t1[0], playerName1: t1[0].toUpperCase(), playerId2: t1[1], playerName2: t1[1].toUpperCase(),
        playerId3: t2[0], playerName3: t2[0].toUpperCase(), playerId4: t2[1], playerName4: t2[1].toUpperCase(),
        teamElo1: 1000, teamElo2: 1000, team1Score, team2Score: 1 - team1Score
    });
    const games = [
        double(['a', 'b'], ['c', 'd'], 1), double(['b', 'a'], ['d', 'c'], 1),
        double(['c', 'd'], ['a', 'b'], 1), double(['a', 'b'], ['c', 'd'], 1),
        double(['a', 'c'], ['b', 'd'], 0)
    ];
    const stats = computeTeamStats(games);
    const ab = stats.pairs.get(teamPairKey('a', 'b'));

    check('parret tælles uanset rækkefølge og side', [ab.games, ab.wins, ab.losses], [4, 3, 1]);
    // Lige hold: hver sejr giver +16, hvert nederlag -16.
    check('Eloen regnes ud igen som /accept gjorde', ab.elo, 3 * 16 - 16);
    check('opgøret samler begge sider af kampen',
        stats.rivalries.get(`${teamPairKey('a', 'b')} vs ${teamPairKey('c', 'd')}`).games, 4);
    // a: 3/5 = 60% i alt, b: 4/5 = 80% i alt. Sammen 75% mod gennemsnit 70%.
    check('kemi er sejrsprocent sammen minus gennemsnittet af de to', Math.round(ab.chemistry * 100), 5);

    const names = new Map([[teamPairKey('a', 'b'), 'Nordic Chaos']]);
    const nameOf = pid => pid.toUpperCase();
    const s4 = teamStatsScope(4, 4);
    const overview = formatTeamStats(stats, s4, nameOf, names);
    check('oversigten viser holdnavnet foran spillerne', overview.includes('1. **Nordic Chaos** (A & B) — 4 games'), true);
    check('et par med én kamp kommer ikke på procentlisten', /Best win rate[^]*A & C/.test(overview.split('📈')[0]), false);
    check('rivaliseringen viser stillingen', overview.includes('**Nordic Chaos** (A & B) 3–1 C & D'), true);

    const personal = formatPlayerTeamStats(stats, s4, 'c', nameOf, names);
    check('mest spillede makker', personal.includes('Most played with: D — 4 games, 1W–3L'), true);
    // A og B har begge slået c tre gange med c+d, men B også i kampen med b+d.
    check('nemesis er den man har tabt mest til', personal.includes('Nemesis: B — beat you 4 times'), true);
    check('ingen kampe giver en pæn besked',
        formatPlayerTeamStats(stats, s4, 'x', () => 'X', names).endsWith('No doubles have been played this season yet.'), true);
    // Bets: e satser på a+b og vinder to gange (+3 hver ved lige hold, 20% af 16)
    // og taber én gang. f taber sit eneste bet. Bets på en kamp der ikke er gjort
    // op tæller ikke.
    const withBets = (game, bets, betsSettled = true) => ({ ...game, betsSettled, bets: bets.map(([playerId, team]) => ({ playerId, playerName: playerId.toUpperCase(), team })) });
    const betStats = computeTeamStats([
        withBets(double(['a', 'b'], ['c', 'd'], 1), [['e', 1], ['f', 2]]),
        withBets(double(['a', 'b'], ['c', 'd'], 1), [['e', 1]]),
        withBets(double(['a', 'b'], ['c', 'd'], 0), [['e', 1]]),
        withBets(double(['a', 'b'], ['c', 'd'], 0), [['e', 2]], false)
    ]);
    const e = betStats.bettors.get('e');
    check('bets regnes ud igen som settleBets gjorde', [e.games, e.wins, e.losses, e.elo], [3, 2, 1, 3]);
    check('et tabt bet trækker fra', betStats.bettors.get('f').elo, -3);
    const betOverview = formatTeamStats(betStats, s4, nameOf, names);
    check('bedste bettor vises med netto og rekord', betOverview.includes('💰 **Best bettors on doubles** (Elo won minus lost with /bet)\n1. E — +3 Elo net (2W–1L in 3 bets)'), true);
    check('en bettor i minus kommer ikke på listen', /Best bettors[^]*F —/.test(betOverview), false);
    check('ingen bets giver ingen bet-sektion', overview.includes('Best bettors'), false);
    check('spillervisningen viser egne bets',
        formatPlayerTeamStats(betStats, s4, 'f', nameOf, names).endsWith('💰 Bets: -3 Elo net (0W–1L in 1 bet)'), true);
    check('en bettor uden doubler ser stadig sine bets',
        formatPlayerTeamStats(betStats, s4, 'e', nameOf, names).includes('No doubles have been played this season yet.\n\n💰 Bets: +3 Elo net'), true);

    check('ingen kampe i sæsonen', formatTeamStats(computeTeamStats([]), teamStatsScope(1, 1), nameOf, names).endsWith('No doubles have been played this season yet.'), true);

    check('en afsluttet sæson står i datid',
        formatTeamStats(computeTeamStats([]), teamStatsScope(2, 4), nameOf, names), '👥 **Team stats — Season 2** 👥\nNo doubles were played in season 2.');
    check('alle sæsoner får sin egen overskrift',
        formatTeamStats(stats, teamStatsScope(null, 4), nameOf, names).startsWith('👥 **Team stats — All seasons** 👥\n5 doubles played across all seasons'), true);
    check('spillervisningen følger perioden',
        formatPlayerTeamStats(stats, teamStatsScope(3, 4), 'c', nameOf, names).startsWith("👥 **C's teams — Season 3** 👥"), true);
}

// Sæsonfiltret skal give de samme kampe som seasonAt placerer i sæsonen.
{
    const ends = [
        { seasonId: 1, endedAt: new Date('2026-03-01T12:00:00.500Z') },
        { seasonId: 2, endedAt: new Date('2026-06-01T12:00:00Z') }
    ];
    const id = filter => Object.fromEntries(Object.entries(filter._id ?? {}).map(([op, oid]) => [op, oid.getTimestamp().toISOString()]));
    check('første sæson har kun en slutgrænse', id(seasonGameIdFilter(1, ends)), { $lt: '2026-03-01T12:00:01.000Z' });
    check('en midterste sæson har begge grænser', id(seasonGameIdFilter(2, ends)),
        { $gte: '2026-03-01T12:00:01.000Z', $lt: '2026-06-01T12:00:00.000Z' });
    check('den igangværende sæson har kun en startgrænse', id(seasonGameIdFilter(3, ends)), { $gte: '2026-06-01T12:00:00.000Z' });
    check('uden arkiverede sæsoner tæller alt', seasonGameIdFilter(1, []), {});
    check('grænsen følger seasonAt',
        [seasonAt(new Date('2026-03-01T12:00:00Z'), ends), seasonAt(new Date('2026-03-01T12:00:01Z'), ends),
         seasonAt(new Date('2026-06-01T11:59:59Z'), ends), seasonAt(new Date('2026-06-01T12:00:00Z'), ends)], [1, 2, 2, 3]);
}

// --- Autocomplete ---

// Forslagene i /bet og /result viser hvem der står på hvert hold.
{
    const double = { type: 'double', playerId1: 'a', playerId2: 'b', playerId3: 'c', playerId4: 'd',
        playerName1: 'Anna', playerName2: 'Bo', playerName3: 'Carl', playerName4: 'Dorte' };
    const other = { type: 'double', playerId1: 'e', playerId2: 'f', playerId3: 'g', playerId4: 'h',
        playerName1: 'Eva', playerName2: 'Finn', playerName3: 'Gry', playerName4: 'Hans' };
    const single = { type: 'single', playerId1: 'a', playerId2: 'c', playerName1: 'Anna', playerName2: 'Carl' };
    const names = new Map([[teamPairKey('a', 'b'), 'Nordic Chaos']]);

    check('/bet team viser holdnavn og spillere for den eneste kamp', betTeamChoices([double], names, undefined), [
        { name: 'Team 1 — Nordic Chaos (Anna & Bo)', value: 1 },
        { name: 'Team 2 (Carl & Dorte)', value: 2 }
    ]);
    check('/bet team følger match-feltet', betTeamChoices([double, other], names, 2).map(c => c.name),
        ['Team 1 (Eva & Finn)', 'Team 2 (Gry & Hans)']);
    check('/bet team beder om match når flere kampe kører', betTeamChoices([double, other], names, undefined).map(c => c.value), [1, 2]);
    check('/bet team uden kampe', betTeamChoices([], names, undefined)[0].name, 'Team 1 (no match is running)');
    check('/bet team med et match der ikke findes', betTeamChoices([double], names, 3)[0].name, 'Team 1 (there is no match 3)');
    check('/bet team i en single', betTeamChoices([single], names, undefined).map(c => c.name), ['Team 1 (Anna)', 'Team 2 (Carl)']);

    check('/bet match lister kampene', betMatchChoices([double, other], names, ''), [
        { name: '1: Nordic Chaos (Anna & Bo) vs Carl & Dorte', value: 1 },
        { name: '2: Eva & Finn vs Gry & Hans', value: 2 }
    ]);
    check('/bet match filtrerer på det tastede', betMatchChoices([double, other], names, '2').map(c => c.value), [2]);

    const teamNames = { 1: 'Nordic Chaos', 2: null };
    check('/result viser det tastede tal med holdet', resultScoreChoices(double, 2, teamNames, '7'),
        [{ name: 'Team 2 (Carl & Dorte): 7', value: 7 }]);
    check('/result viser kun holdet før man har tastet', resultScoreChoices(double, 1, teamNames, ''),
        [{ name: 'Team 1 — Nordic Chaos (Anna & Bo): 0', value: 0 }]);
    check('/result med holdnavn', resultScoreChoices(double, 1, teamNames, '10')[0].name, 'Team 1 — Nordic Chaos (Anna & Bo): 10');
    check('/result uden kamp', resultScoreChoices(null, 1, null, '3')[0].name, 'Team 1: 3');
    check('/result ignorerer andet end tal', resultScoreChoices(double, 1, teamNames, 'abc'), []);

    const long = { ...double, playerName1: 'x'.repeat(120) };
    check('forslag holdes under 100 tegn', betTeamChoices([long], new Map(), undefined)[0].name.length, 100);
}

// --- Fejl ---

// Kun når forbindelsen aldrig kom op, kan botten love at intet er gemt.
{
    const unreachable = Object.assign(new Error('timed out'), { connectAttemptsMs: [5001, 5002, 5003] });
    check('en database der ikke kunne nås: intet er gemt', commandErrorReply(unreachable),
        { content: '❌ Kunne ikke få forbindelse til databasen, så intet er gemt. Prøv igen om lidt.' });
    check('en fejl undervejs lover intet', commandErrorReply(new Error('boom')),
        { content: '❌ Der skete en uventet fejl i databasen. Prøv igen senere.' });
}

// --- Hjælp ---

// Discord afviser hele svaret over 2000 tegn. Kanal-links gør teksten længst, så
// begge varianter måles. Et 19-cifret id er det længste Discord laver i dag.
{
    const longest = { RNGDLE_CHANNEL_ID: '1'.repeat(19), WORDLE_CHANNEL_ID: '1'.repeat(19) };
    for (const [label, env] of [['med kanal-links', longest], ['uden kanal-links', {}]]) {
        check(`/help holder sig under 2000 tegn ${label}`, [...helpMessage(env)].length <= 2000, true);
    }
    check('/help nævner /team-stats', helpMessage({}).includes('/team-stats'), true);
}

if (failures.length) {
    console.error('❌ Svarvejen opfører sig ikke som forventet:');
    for (const f of failures) console.error('   ' + f);
    process.exit(1);
}

console.log('✅ Svar leveres korrekt, pointene skrives med $inc, holdnavne er sikre at vise, og historikkens percentiler passer, og dagsresultatet kårer podiet og rekorderne');
