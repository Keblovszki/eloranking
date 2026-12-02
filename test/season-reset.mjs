// Test af det månedlige sæsonskifte: at sæsonen skifter præcis én gang den 1. i
// måneden kl. 7, at slutstillingen bliver skrevet i kanalen, og at et afbrudt skifte
// bliver gjort færdigt uden at nulstille ranglisten to gange.
//
//   node test/season-reset.mjs

import {
    monthlyResetMonth, runMonthlyReset,
    formatRankingRows, formatStatsRows, splitIntoMessages, formatSeasonEnd
} from '../src/index.js';

const failures = [];

function check(label, actual, expected) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a !== e) failures.push(`${label}\n     forventet ${e}\n     fik       ${a}`);
}

const CHANNEL = 'chan-1';
const OTHER_CHANNEL = 'chan-2';

function player(playerId, name, doubleRanking, extra = {}) {
    return {
        playerId, name, channelId: CHANNEL, singleRanking: 1000, doubleRanking,
        wins: 0, loses: 0, winningStreak: 0, losingStreak: 0, ...extra
    };
}

// Lige nok af MongoDB til sæsonskiftet: filtre på lighed og sortering på ét felt.
function fakeCollection(docs = []) {
    const matching = filter => docs.filter(d => Object.entries(filter).every(([k, v]) => d[k] === v));
    return {
        docs,
        async findOne(filter, { sort } = {}) {
            const found = matching(filter);
            if (sort) {
                const [[field, direction]] = Object.entries(sort);
                found.sort((a, b) => (a[field] - b[field]) * direction);
            }
            return found[0] ?? null;
        },
        find(filter) {
            return { toArray: async () => matching(filter) };
        },
        async insertMany(added) {
            docs.push(...added);
        },
        async deleteMany(filter) {
            for (const doc of matching(filter)) docs.splice(docs.indexOf(doc), 1);
        },
        async updateOne(filter, { $set }) {
            const [doc] = matching(filter);
            if (doc) Object.assign(doc, $set);
            else docs.push({ ...filter, ...$set });
        }
    };
}

function fakeDatabase({ players = [], seasons = [], settings = [] } = {}) {
    const collections = {
        Players: fakeCollection(players), Seasons: fakeCollection(seasons), Settings: fakeCollection(settings)
    };
    return {
        collections,
        db: { collection: name => collections[name] },
        client: { startSession: () => ({ withTransaction: run => run(), endSession: async () => {} }) }
    };
}

// Fanger kaldene til Discord. Medlemslisten giver Anna et nick, så det kan ses
// at annonceringen viser det navn folk har nu.
async function withDiscord({ postStatus = 200 }, run) {
    const real = globalThis.fetch;
    const posted = [];
    globalThis.fetch = async (url, init = {}) => {
        const path = new URL(url).pathname.slice('/api/v10'.length);
        if (init.method === 'POST') {
            posted.push({ path, body: JSON.parse(init.body) });
            return new Response('{}', { status: postStatus });
        }
        if (path.startsWith('/channels/')) return Response.json({ guild_id: 'guild-1' });
        return Response.json([{ nick: 'Anna Banana', user: { id: 'p1', username: 'anna' } }]);
    };
    try {
        await run();
    } finally {
        globalThis.fetch = real;
    }
    return posted;
}

const env = { DISCORD_BOT_TOKEN: 'token' };
// Kl. 07:00 i København den 1. december.
const FIRST_MORNING = new Date('2026-12-01T06:00:00Z');

// --- Hvornår ---

// Klokken følger København, ikke UTC: kl. 7 ligger en eller to timer før UTC's,
// alt efter sommertid.
{
    check('kl. 7 dansk vintertid', monthlyResetMonth(FIRST_MORNING), '2026-12');
    check('lige før kl. 7 dansk vintertid', monthlyResetMonth(new Date('2026-12-01T05:55:00Z')), null);
    check('kl. 7 dansk sommertid', monthlyResetMonth(new Date('2026-07-01T05:00:00Z')), '2026-07');
    check('lige før kl. 7 dansk sommertid', monthlyResetMonth(new Date('2026-07-01T04:55:00Z')), null);
    check('lige efter midnat den 1.', monthlyResetMonth(new Date('2026-11-30T23:30:00Z')), null);
    check('sidst på dagen den 1.', monthlyResetMonth(new Date('2026-12-01T22:30:00Z')), '2026-12');
    check('den 2. er begyndt i København', monthlyResetMonth(new Date('2026-12-01T23:30:00Z')), null);
    check('midt i måneden', monthlyResetMonth(new Date('2026-12-15T10:00:00Z')), null);
}

// --- Beskederne ---

{
    const rows = [
        player('p1', 'Anna', 1100, { winningStreak: 5 }),
        player('p2', 'Bo', 1050),
        player('p3', 'Carl', 1050),
        player('p4', 'Dan', 900, { losingStreak: 10 })
    ];
    check('samme rating deler plads, og pladsen efter springer over',
        formatRankingRows(rows, 'doubleRanking', null),
        ['🥇Anna: 1100 🔥', '🥈Bo: 1050 ', '🥈Carl: 1050 ', '4. Dan: 900 💩']);
    check('ranglisten viser det nuværende navn',
        formatRankingRows(rows.slice(0, 1), 'doubleRanking', new Map([['p1', 'Anna Banana']])),
        ['🥇Anna Banana: 1100 🔥']);
}

{
    const rows = [
        player('p2', 'Bo', 1000, { wins: 1, loses: 3, losingStreak: 2 }),
        player('p1', 'Anna', 1000, { wins: 3, loses: 1, winningStreak: 3 }),
        player('p3', 'Carl', 1000)
    ];
    check('stats står alfabetisk med kampe, sejrsprocent og stime', formatStatsRows(rows, null), [
        'Anna - MP: 4, WR: 75.00%, Streak: W3',
        'Bo - MP: 4, WR: 25.00%, Streak: L2',
        'Carl - MP: 0, WR: 0%, Streak: -'
    ]);
}

{
    check('korte lister bliver til én besked', splitIntoMessages(['a', 'b', 'c'], 10), ['a\nb\nc']);
    check('en lang liste deles mellem linjerne', splitIntoMessages(['aaaa', 'bbbb', 'cccc'], 9), ['aaaa\nbbbb', 'cccc']);
    check('ingen linjer giver ingen besked', splitIntoMessages([], 10), []);

    const many = Array.from({ length: 80 }, (_, i) => player(`p${i}`, `Spiller nummer ${i} med et langt navn`, 1000 + i));
    const messages = formatSeasonEnd(3, many, null);
    check('en stor kanal holder hver besked under 2000 tegn', messages.every(m => [...m].length <= 2000), true);
    check('en stor kanal mister ingen spillere',
        messages.join('\n').split('\n').filter(line => line.includes('Spiller nummer')).length, 160);
}

{
    const [ranking, stats, ...rest] = formatSeasonEnd(3, [player('p2', 'Bo', 950), player('p1', 'Anna', 1050)], null);
    check('sæsonen slutter med to beskeder', rest.length, 0);
    check('først double-ranglisten, bedste øverst', ranking.split('\n'), [
        '🏁 **Season 3 is over!** Season 4 starts now, and everyone is back at 1000.',
        '',
        '🏆 **Double Ranking — Season 3** 🏆',
        '--------------------------------------',
        '🥇Anna: 1050 ',
        '🥈Bo: 950 '
    ]);
    check('så statistikken', stats.split('\n'), [
        '📊 **Stats — Season 3** 📊',
        'Anna - MP: 0, WR: 0%, Streak: -',
        'Bo - MP: 0, WR: 0%, Streak: -'
    ]);
}

// --- Skiftet ---

// Den 1.: ranglisten arkiveres og tømmes, og slutstillingen skrives i kanalen.
{
    const { client, db, collections } = fakeDatabase({
        players: [player('p1', 'Anna', 1050), player('p2', 'Bo', 950), { ...player('p9', 'Ida', 1200), channelId: OTHER_CHANNEL }]
    });
    const posted = await withDiscord({}, () => runMonthlyReset(client, db, env, CHANNEL, FIRST_MORNING));

    check('ranglisten er tømt, og andre kanaler er urørt', collections.Players.docs.map(p => p.playerId), ['p9']);
    check('spillerne er arkiveret som sæson 1',
        collections.Seasons.docs.map(p => [p.playerId, p.seasonId, p.doubleRanking]), [['p1', 1, 1050], ['p2', 1, 950]]);
    check('to beskeder i kanalen', posted.map(p => p.path), ['/channels/chan-1/messages', '/channels/chan-1/messages']);
    check('ranglisten viser det nuværende navn', posted[0].body.content.includes('🥇Anna Banana: 1050'), true);
    check('statistikken følger efter', posted[1].body.content.startsWith('📊 **Stats — Season 1** 📊'), true);
    check('ingen bliver pinget', posted.map(p => p.body.allowed_mentions), [{ parse: [] }, { parse: [] }]);

    // Resten af dagens tick: nye spillere er sæson 2 og skal have lov at blive.
    collections.Players.docs.push(player('p3', 'Carl', 1016));
    const later = await withDiscord({}, () => runMonthlyReset(client, db, env, CHANNEL, new Date('2026-12-01T09:00:00Z')));
    check('senere samme dag sker der intet', [later.length, collections.Players.docs.length, collections.Seasons.docs.length], [0, 2, 2]);

    const midMonth = await withDiscord({}, () => runMonthlyReset(client, db, env, CHANNEL, new Date('2026-12-15T06:00:00Z')));
    check('midt i måneden sker der intet', [midMonth.length, collections.Seasons.docs.length], [0, 2]);

    const tooEarly = await withDiscord({}, () => runMonthlyReset(client, db, env, CHANNEL, new Date('2027-01-01T05:55:00Z')));
    check('før kl. 7 den 1. sker der intet', [tooEarly.length, collections.Players.docs.length], [0, 2]);

    await withDiscord({}, () => runMonthlyReset(client, db, env, CHANNEL, new Date('2027-01-01T06:00:00Z')));
    check('næste måned arkiveres sæson 2',
        collections.Seasons.docs.filter(p => p.seasonId === 2).map(p => p.playerId), ['p3']);
}

// Discord svarer ikke: sæsonen er arkiveret, men skiftet er ikke færdigt. Næste
// tick skriver slutstillingen og lader dem der er kommet til i mellemtiden være.
{
    const { client, db, collections } = fakeDatabase({ players: [player('p1', 'Anna', 1050)] });
    let error = null;
    await withDiscord({ postStatus: 500 }, () =>
        runMonthlyReset(client, db, env, CHANNEL, FIRST_MORNING).catch(e => { error = e; }));
    check('en afvist besked er en fejl', error?.message.includes('500'), true);
    check('skiftet er ikke markeret som færdigt', collections.Settings.docs, []);

    collections.Players.docs.push(player('p2', 'Bo', 1016));
    const retried = await withDiscord({}, () => runMonthlyReset(client, db, env, CHANNEL, new Date('2026-12-01T06:05:00Z')));
    check('næste tick skriver slutstillingen', retried.length, 2);
    check('næste tick annoncerer den arkiverede sæson', retried[0].body.content.includes('Season 1 is over'), true);
    check('næste tick nulstiller ikke igen',
        [collections.Players.docs.map(p => p.playerId), collections.Seasons.docs.map(p => p.playerId)], [['p2'], ['p1']]);
    check('nu er skiftet færdigt', collections.Settings.docs, [{ channelId: CHANNEL, monthlyResetMonth: '2026-12' }]);
}

// En tom rangliste har ingen sæson at afslutte. Måneden er stadig brugt, så dem
// der begynder at spille senere på dagen ikke bliver nulstillet.
{
    const { client, db, collections } = fakeDatabase();
    const posted = await withDiscord({}, () => runMonthlyReset(client, db, env, CHANNEL, FIRST_MORNING));
    check('tom rangliste: ingen besked og ingen sæson', [posted.length, collections.Seasons.docs.length], [0, 0]);

    collections.Players.docs.push(player('p1', 'Anna', 1016));
    await withDiscord({}, () => runMonthlyReset(client, db, env, CHANNEL, new Date('2026-12-01T09:00:00Z')));
    check('tom rangliste: dagens første spillere bliver stående', collections.Players.docs.length, 1);
}

// Admin har selv kørt /reset-season den 1.: den sæson får sin slutstilling, og
// den nye rangliste bliver ikke nulstillet oveni.
{
    const { client, db, collections } = fakeDatabase({
        players: [player('p2', 'Bo', 1016)],
        seasons: [{ ...player('p1', 'Anna', 1050), seasonId: 4, archivedAt: new Date('2026-12-01T02:00:00Z') }]
    });
    const posted = await withDiscord({}, () => runMonthlyReset(client, db, env, CHANNEL, FIRST_MORNING));
    check('en sæson afsluttet i hånden samme dag annonceres', posted[0].body.content.includes('Season 4 is over'), true);
    check('og ranglisten efter den står urørt',
        [collections.Players.docs.map(p => p.playerId), collections.Seasons.docs.length], [['p2'], 1]);
}

if (failures.length) {
    console.error('❌ Sæsonskiftet opfører sig ikke som forventet:');
    for (const f of failures) console.error('   ' + f);
    process.exit(1);
}

console.log('✅ Sæsonen skifter én gang den 1. i måneden, slutstillingen skrives i kanalen, og et afbrudt skifte gøres færdigt');
