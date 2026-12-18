import { InteractionType, InteractionResponseType, verifyKey } from "discord-interactions";
import { MongoClient, ObjectId } from "mongodb";
import { computeRoll, tierEmoji, MAX_ROLL } from "./rngdle.js";
import {
    WORDLE_APP_ID, WORDLE_START_RATING,
    hasWordleResultLines, parseWordleMessage, wordleEloUpdates, wordleStatsIncrement, wordleScoreLabel
} from "./wordle.js";
import { recordError } from "./error-log.js";
import { connectMongo, neverConnected } from "./mongo.js";

const DB_ELO_NAME = "EloRanking";
const PLAYERS_COLLECTION = "Players";
const PLAYERS_HISTORY_COLLECTION = "Seasons";
const GAMES_COLLECTION = "Games";
const SETTINGS_COLLECTION = "Settings";
// Ét dokument pr. makkerpar pr. kanal. Findes der intet dokument, har parret
// bare ikke noget navn — det er hele "migreringen".
const TEAMS_COLLECTION = "Teams";
// Ét dokument pr. rul. Den gamle "Rngdle"-kollektion stammer fra dengang pointene
// blev skrabet ud af beskeder i kanalen; den bruges ikke længere, og stillingen
// starter forfra her.
const RNGDLE_ROLLS_COLLECTION = "RngdleRolls";
// Kommandoer der hører til spillet frem for Elo-ranglisten.
const RNGDLE_COMMANDS = new Set(["roll", "roll-ranking", "roll-stats", "roll-history"]);
// Kommandoer der hører til Wordle-ranglisten. Der er ingen kommando til at
// indsende et resultat — dem læser cron'en ud af Wordle-appens egen besked.
const WORDLE_COMMANDS = new Set([
    "wordle-ranking", "wordle-stats", "wordle-day", "wordle-seasons", "wordle-reset-season"
]);
const HANNIBAL_ID = "253543574342205440";
const K = 32;
// En tilskuer får 20% af det holdet han satsede på vandt eller tabte — dog
// altid mindst 1 point, så et væddemål aldrig er gratis.
const BET_SHARE = 0.2;
const BET_MINIMUM = 1;
// 4 spillere kan kun deles op i 3 forskellige holdkombinationer, så 2 rerolls
// er nok til at have set dem alle. Uden et loft kan man rulle til man får den
// makker man gerne vil have — og så er der ikke meget "random" tilbage.
const MAX_REROLLS = 2;

export default {
    async scheduled(event, env, ctx) {
        ctx.waitUntil(enforceRngdleBans(env).catch(err => recordError(env, "cron:rngdle-bans", err)));
        ctx.waitUntil(announceRngdleWinner(env).catch(err => recordError(env, "cron:rngdle-winner", err)));
        ctx.waitUntil(ingestWordleResults(env).catch(err => recordError(env, "cron:wordle", err)));
        ctx.waitUntil(resetMonthlySeasons(env).catch(err => recordError(env, "cron:season-reset", err)));
    },

    async fetch(request, env, ctx) {
        // 1. Verificer Discord signatur
        const signature = request.headers.get('x-signature-ed25519');
        const timestamp = request.headers.get('x-signature-timestamp');
        const body = await request.arrayBuffer();

        const isValid = await verifyKey(body, signature, timestamp, env.DISCORD_PUBLIC_KEY);
        if (!isValid) {
            // Discord viser "Applikationen svarede ikke" for ALT der ikke er et
            // gyldigt svar — også et 401. Uden denne linje ser en afvist signatur
            // ud som en helt normal "Ok"-invocation i loggen.
            console.error(`Afvist signatur: sig=${!!signature} ts=${timestamp} bytes=${body.byteLength}`);
            return new Response("Invalid signature", { status: 401 });
        }

        const interaction = JSON.parse(new TextDecoder().decode(body));
        const colo = request.cf?.colo;

        if (interaction.type === InteractionType.PING) {
            return Response.json({ type: InteractionResponseType.PONG });
        }

        // Klik på "Show badges"-knappen. Det rullede tal sidder i custom_id, og
        // computeRoll er en ren funktion, så hele badge-listen kan genberegnes
        // uden en databaseopslag.
        if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
            const customId = interaction.data.custom_id;
            if (customId.startsWith("rngdle_badges:")) {
                const number = Number(customId.slice("rngdle_badges:".length));
                const breakdown = formatBadgeBreakdown(computeRoll(number));
                return Response.json({
                    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                    data: { content: breakdown, flags: 64 }
                });
            }
            // Bladring i /roll-history. Siden kræver et databaseopslag, så klikket
            // kvitteres med det samme og beskeden redigeres bagefter.
            if (customId.startsWith("rngdle_history:")) {
                const [, targetId, page] = customId.split(":");
                ctx.waitUntil(turnRngdleHistoryPage(interaction, env, targetId, Number(page), colo).catch(
                    err => recordError(env, "roll-history-page", err, { user: interaction.member?.user?.id, colo })
                ));
                return Response.json({ type: InteractionResponseType.DEFERRED_UPDATE_MESSAGE });
            }
            console.error(`Ukendt komponent: ${customId}`);
            return new Response("Unknown component", { status: 400 });
        }

        // Forslag mens man skriver i /bet og /result. Her kan vi ikke kvittere
        // først og svare bagefter — Discord vil have forslagene inden for 3
        // sekunder. Kommer de ikke, kan man stadig bare taste tallet selv.
        if (interaction.type === InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE) {
            const choices = await autocompleteWithin(interaction, env, AUTOCOMPLETE_BUDGET_MS);
            return Response.json({
                type: InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
                data: { choices }
            });
        }

        if (interaction.type === InteractionType.APPLICATION_COMMAND) {
            const { name, options } = interaction.data;
            const global_name = memberDisplayName(interaction.member);
            const id = interaction.member.user.id;
            const channel_id = interaction.channel_id;

            // RNGdle-kanalen og Elo-kanalerne holdes adskilt. Elo-kommandoerne
            // scopes på channelId, så brugt i RNGdle-kanalen ville de bygge en
            // helt separat ranking op ved siden af den rigtige — og omvendt hører
            // spillet kun hjemme ét sted, så der er én fælles stilling.
            // Afvises før DB-forbindelsen, så et blokeret kald ikke koster en
            // connection. Uden RNGDLE_CHANNEL_ID (fx lokalt) er alt tilladt overalt.
            const isRngdleCommand = RNGDLE_COMMANDS.has(name);
            if (env.RNGDLE_CHANNEL_ID) {
                const inRngdleChannel = channel_id === env.RNGDLE_CHANNEL_ID;
                if (inRngdleChannel && !isRngdleCommand) {
                    return Response.json({
                        type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                        data: {
                            content: "Commands are disabled here — this channel is only for RNGdle. Use **/roll** or **/roll-ranking**.",
                            flags: 64
                        }
                    });
                }
                if (!inRngdleChannel && isRngdleCommand) {
                    return Response.json({
                        type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                        data: {
                            content: `RNGdle is played in <#${env.RNGDLE_CHANNEL_ID}> — roll over there.`,
                            flags: 64
                        }
                    });
                }
            }

            // Samme adskillelse for Wordle-kanalen: dens stilling hører til den
            // kanal, og Elo-kommandoerne har intet at gøre der.
            const isWordleCommand = WORDLE_COMMANDS.has(name);
            if (env.WORDLE_CHANNEL_ID) {
                const inWordleChannel = channel_id === env.WORDLE_CHANNEL_ID;
                if (inWordleChannel && !isWordleCommand) {
                    return Response.json({
                        type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                        data: {
                            content: "Commands are disabled here — this channel is only for Wordle. Use **/wordle-ranking** or **/wordle-stats**.",
                            flags: 64
                        }
                    });
                }
                if (!inWordleChannel && isWordleCommand) {
                    return Response.json({
                        type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                        data: {
                            content: `The Wordle ranking lives in <#${env.WORDLE_CHANNEL_ID}> — ask over there.`,
                            flags: 64
                        }
                    });
                }
            }

            // Bandlyste kan hverken rulle eller trække stillingen frem.
            if (isRngdleCommand && getBannedRngdleIds(env).has(id)) {
                return Response.json({
                    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                    data: { content: "You are banned from RNGdle.", flags: 64 }
                });
            }
            if (isWordleCommand && getBannedWordleIds(env).has(id)) {
                return Response.json({
                    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                    data: { content: "You are banned from the Wordle ranking.", flags: 64 }
                });
            }

            // Discord kasserer svaret hvis der ikke er kommet et inden for 3
            // sekunder. Derfor kvitterer vi med det samme og redigerer beskeden
            // bagefter — så har vi 15 minutter i stedet, og arbejdet ligger i
            // waitUntil, hvor det ikke bliver afbrudt af at Discord lukker
            // forbindelsen. Uden det kunne fx /accept nå at markere kampen som
            // afgjort i databasen uden nogensinde at nå at skrive det i kanalen.
            ctx.waitUntil(replyToCommand(interaction, env, ctx, colo).catch(
                err => recordError(env, "deliver-reply", err, { command: name, user: id, colo })
            ));
            return Response.json({
                type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
                data: EPHEMERAL_COMMANDS.has(name) ? { flags: 64 } : {}
            });
        }
        console.error(`Ukendt interaction-type: ${interaction.type}`);
        return new Response("Unknown interaction", { status: 400 });
    }
};

// --- Kommandoer ---

// Kommandoer hvis svar ALTID er ephemeral. Det skal afgøres allerede når vi
// kvitterer, for en besked kan ikke skifte synlighed bagefter. /roll står ikke
// på listen: den er offentlig i det almindelige tilfælde, og sendReply klarer
// det ephemerale "du har allerede rullet i dag".
export const EPHEMERAL_COMMANDS = new Set([
    "roll-ranking", "roll-stats", "roll-history", "bet", "team-name", "team-list", "random-teams",
    "wordle-ranking", "wordle-stats", "wordle-day", "wordle-seasons"
]);

async function replyToCommand(interaction, env, ctx, colo) {
    // Én linje pr. kommando, også når alt gik godt. "Applikationen svarede ikke"
    // kommer sjældent og aldrig mens nogen kigger med, så det afgørende er
    // bagefter at kunne se om kommandoen overhovedet nåede frem, og hvor længe
    // den var undervejs.
    const started = Date.now();
    const label = `${interaction.data.name} bruger=${interaction.member?.user?.id}`;

    let reply;
    try {
        reply = await runCommand(interaction, env, ctx, colo);
    } catch (error) {
        await recordError(env, "command", error, {
            command: interaction.data.name, user: interaction.member?.user?.id, ms: Date.now() - started, colo
        });
        reply = commandErrorReply(error);
    }
    await sendReply(interaction, reply);
    console.log(`${label} leveret efter ${Date.now() - started} ms`);
}

// Kom forbindelsen aldrig op, er intet skrevet, og det får brugeren at vide. En
// fejl under selve kommandoen kan have nået at skrive noget, så dér loves intet.
export function commandErrorReply(error) {
    return { content: neverConnected(error)
        ? "❌ Kunne ikke få forbindelse til databasen, så intet er gemt. Prøv igen om lidt."
        : "❌ Der skete en uventet fejl i databasen. Prøv igen senere." };
}

// Kvitteringen er allerede sendt, så svaret leveres ved at redigere den.
// Interaction-tokenet er sin egen autentifikation — der skal ikke bot-token på.
export async function sendReply(interaction, reply) {
    const base = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}`;
    const json = { "Content-Type": "application/json" };

    // Discord afviser en tom besked, og så bliver kvitteringen stående som en
    // "tænker"-boble der aldrig bliver til noget. Hellere en intetsigende linje
    // end en kommando der ser ud til at hænge for evigt.
    if (!reply?.content) reply = { ...reply, content: "Done." };

    // Ephemeral kan ikke sættes på en redigering; den fulgte med kvitteringen.
    // Passer svaret ikke til den, sender vi det som en followup med de rigtige
    // flag og fjerner kvitteringen i stedet. Discord gør den første followup
    // efter en ubesvaret kvittering til en redigering af den og ser bort fra
    // flaget, så kvitteringen får en pladsholder først. Followup før sletning:
    // fejler sletningen, står pladsholderen tilbage — fejler followuppen, står
    // brugeren uden svar overhovedet.
    const wantsEphemeral = (reply.flags & 64) === 64;
    if (wantsEphemeral !== EPHEMERAL_COMMANDS.has(interaction.data.name)) {
        const held = await fetch(`${base}/messages/@original`, {
            method: "PATCH", headers: json, body: JSON.stringify({ content: "…" })
        });
        if (!held.ok) console.error(`Discord placeholder failed (${held.status}): ${await held.text()}`);
        const posted = await fetch(base, { method: "POST", headers: json, body: JSON.stringify(reply) });
        if (!posted.ok) console.error(`Discord followup failed (${posted.status}): ${await posted.text()}`);
        await fetch(`${base}/messages/@original`, { method: "DELETE" });
        return;
    }

    const { flags, ...content } = reply;
    const res = await fetch(`${base}/messages/@original`, {
        method: "PATCH", headers: json, body: JSON.stringify(content)
    });
    if (!res.ok) console.error(`Discord edit failed (${res.status}): ${await res.text()}`);
}

async function runCommand(interaction, env, ctx, colo) {
    const { name, options } = interaction.data;
    const global_name = memberDisplayName(interaction.member);
    const id = interaction.member.user.id;
    const channel_id = interaction.channel_id;
    const guild_id = interaction.guild_id;

    const client = await connectMongo(env, { colo });
    try {
        const db = client.db(DB_ELO_NAME);

        // Hjælpefunktion til at sende svar tilbage
        const respond = (msg, components) => ({
            content: msg, ...(components ? { components } : {})
        });

        // Ephemeral svar: kun personen der kørte kommandoen ser det — og
        // dermed ser ingen andre slash-kommandoens parametre (fx team:1).
        const respondEphemeral = (msg, components) => ({
            content: msg, flags: 64, ...(components ? { components } : {})
        });

        // Offentlig besked i kanalen. Vi sender en HELT ALMINDELIG kanalbesked
        // (ikke en interaction-followup), så den ikke vises som et svar på den
        // skjulte ephemeral-besked. Den afslører hverken parametre eller hold.
        // Kræver bot-tokenet som Cloudflare-secret (DISCORD_BOT_TOKEN) — hvis
        // den mangler, springes beskeden bare over, så /bet stadig virker.
        const announce = (msg) => {
            if (!env.DISCORD_BOT_TOKEN) return;
            ctx.waitUntil(fetch(
                `https://discord.com/api/v10/channels/${channel_id}/messages`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}`
                    },
                    body: JSON.stringify({ content: msg })
                }
            ));
        };

        // 3. Routing af kommandoer
        switch (name) {

            // --- ADMIN COMMANDS ---

            case "force-cancel":
                if (id !== HANNIBAL_ID) return respond("Only admins can use this command!");
                await db.collection(GAMES_COLLECTION).updateMany(
                    { status: { $in: ["pending", "started", "result"] }, channelId: channel_id },
                    { $set: { status: "cancelled" } }
                );
                return respond("You have now reset the full set of games!");

            case "reset-season": {
                if (id !== HANNIBAL_ID) return respond("Only admins can use this command!");
                let endedSeasonId;
                try {
                    endedSeasonId = await archiveEloSeason(client, db, channel_id);
                } catch (e) {
                    return respond("An error occurred during the archive process.");
                }
                if (endedSeasonId === null) return respond("There are no players to archive. The ranking is already empty.");
                return respond(`Successfully archived Season ${endedSeasonId} and reset the ranking for Season ${endedSeasonId + 1}!`);
            }

            case "blind-season-toggle":
                if (id !== HANNIBAL_ID) return respond("Only admins can use this command!");
                const currentSetting = await db.collection(SETTINGS_COLLECTION).findOne({ channelId: channel_id });
                const isCurrentlyBlind = currentSetting?.isBlind ?? false;
                await db.collection(SETTINGS_COLLECTION).updateOne(
                    { channelId: channel_id }, { $set: { isBlind: !isCurrentlyBlind } }, { upsert: true }
                );
                return respond(`Blind Season is now **${!isCurrentlyBlind ? "ACTIVATED 🙈" : "DEACTIVATED 🐵"}**!`);

            // --- RNGDLE ---

            case "roll": {
                const { dateKey } = getCopenhagenParts(new Date());
                const bannedRollers = getBannedRngdleIds(env);
                const { scored, alreadyRolled, record } = await rollForToday(
                    db, channel_id, id, global_name, dateKey, bannedRollers
                );

                // Rullet er allerede gemt her, så percentilen tæller det selv med.
                const percentile = await getRollPercentile(
                    db, channel_id, scored.totalEP, bannedRollers
                );

                if (alreadyRolled) {
                    return respondEphemeral(
                        `You already rolled today.\n\n${formatRoll(scored, percentile)}\n\nCome back tomorrow.`,
                        rngdleBadgesRow(scored.number)
                    );
                }
                // Rullet er offentligt — det er hele sjovet, og alle skal
                // kunne se hvad de andre fik. Badge-listen holdes ude af den
                // offentlige besked og kan i stedet hentes ephemeral med knappen.
                // En eventuel rekord nævnes derimod med det samme — den er kun
                // sjov i øjeblikket, hvor den bliver sat.
                const parts = [`<@${id}> rolled:`, formatRoll(scored, percentile)];
                const recordLine = formatRecord(record);
                if (recordLine) parts.push(recordLine);

                return respond(parts.join('\n\n'), rngdleBadgesRow(scored.number));
            }

            case "roll-ranking": {
                const banned = getBannedRngdleIds(env);
                const board = options?.find(o => o.name === "board")?.value ?? "all-time";
                const rollNames = await fetchGuildDisplayNames(env, guild_id);

                if (board === "lowest") {
                    const worst = await getRngdleLowestRolls(db, channel_id, banned);
                    return respondEphemeral(
                        formatRngdleLowest(withCurrentNames(worst, rollNames)) ?? "Nobody has rolled yet. Use **/roll** to start."
                    );
                }
                if (board === "highest") {
                    const best = await getRngdleHighestRolls(db, channel_id, banned);
                    return respondEphemeral(
                        formatRngdleHighest(withCurrentNames(best, rollNames)) ?? "Nobody has rolled yet. Use **/roll** to start."
                    );
                }
                if (board === "daily") {
                    const { dateKey } = getCopenhagenParts(new Date());
                    const todays = await getRngdleDailyRolls(db, channel_id, banned, dateKey);
                    return respondEphemeral(
                        formatRngdleDaily(withCurrentNames(todays, rollNames), dateKey) ?? "Nobody has rolled today yet. Use **/roll** to start."
                    );
                }

                const standings = await getRngdleStandings(db, channel_id, banned);
                return respondEphemeral(
                    formatRngdleLeaderboard(withCurrentNames(standings, rollNames, e => e._id)) ?? "Nobody has rolled yet. Use **/roll** to start."
                );
            }

            case "roll-stats": {
                const banned = getBannedRngdleIds(env);
                const targetId = options?.find(o => o.name === "player")?.value ?? id;
                const stats = await getRngdlePlayerStats(db, channel_id, targetId, banned);
                if (!stats) {
                    return respondEphemeral(targetId === id
                        ? "You haven't rolled yet. Use **/roll** to start."
                        : "That player hasn't rolled yet.");
                }
                const statsNames = await fetchGuildDisplayNames(env, guild_id);
                return respondEphemeral(formatRngdlePlayerStats({
                    ...stats, name: currentName(statsNames, targetId, stats.name)
                }));
            }

            case "roll-history": {
                const banned = getBannedRngdleIds(env);
                const targetId = options?.find(o => o.name === "player")?.value ?? id;
                const history = await getRngdlePlayerHistory(db, channel_id, targetId, banned);
                if (!history) {
                    return respondEphemeral(targetId === id
                        ? "You haven't rolled yet. Use **/roll** to start."
                        : "That player hasn't rolled yet.");
                }
                const historyNames = await fetchGuildDisplayNames(env, guild_id);
                const page = rngdleHistoryPage({
                    ...history, name: currentName(historyNames, targetId, history.name)
                }, targetId, 0);
                return respondEphemeral(page.content, page.components);
            }

            // --- WORDLE COMMANDS ---

            case "wordle-ranking": {
                const seasonId = options?.find(o => o.name === "season")?.value;
                if (seasonId !== undefined) {
                    const season = await db.collection(WORDLE_SEASONS_COLLECTION)
                        .findOne({ channelId: channel_id, seasonId });
                    if (!season) {
                        return respondEphemeral(`There is no Wordle season **${seasonId}** — **/wordle-seasons** lists the ones there are.`);
                    }
                    const seasonNames = await fetchGuildDisplayNames(env, guild_id);
                    const seasonStandings = withoutBannedWordlePlayers(season.standings, getBannedWordleIds(env));
                    return respondEphemeral(formatWordleLeaderboard(
                        withCurrentNames(seasonStandings, seasonNames), WORDLE_LEADERBOARD_LIMIT, wordleSeasonTitle(season)
                    ) ?? `Nobody is left on the season ${season.seasonId} leaderboard.`);
                }

                const standings = await getWordleStandings(db, channel_id, getBannedWordleIds(env));
                const wordleNames = await fetchGuildDisplayNames(env, guild_id);
                const wordleSeasonId = await currentSeasonId(db, WORDLE_SEASONS_COLLECTION, channel_id);
                return respondEphemeral(
                    formatWordleLeaderboard(withCurrentNames(standings, wordleNames), WORDLE_LEADERBOARD_LIMIT, wordleSeasonTitle({ seasonId: wordleSeasonId }))
                    ?? "No Wordle results yet — the ranking is built from the Wordle app's daily post."
                );
            }

            case "wordle-seasons": {
                const bannedWordle = getBannedWordleIds(env);
                const seasons = await getWordleSeasons(db, channel_id, bannedWordle);
                const current = await currentWordleSeason(db, channel_id, seasons);
                const listNames = await fetchGuildDisplayNames(env, guild_id);
                return respondEphemeral(formatWordleSeasonList(seasons, current, listNames, bannedWordle));
            }

            case "wordle-reset-season": {
                if (id !== HANNIBAL_ID) return respond("Only admins can use this command!");
                const season = await archiveWordleSeason(client, db, channel_id, getBannedWordleIds(env));
                if (!season) return respond("There are no Wordle results to archive. The ranking is already empty.");
                const resetNames = await fetchGuildDisplayNames(env, guild_id);
                return respond(formatWordleSeasonEnd(season, resetNames));
            }

            case "wordle-stats": {
                const targetId = options?.find(o => o.name === "player")?.value ?? id;
                // En bandlyst kan ikke slås op: svaret er det samme som for en
                // der aldrig har spillet.
                const player = getBannedWordleIds(env).has(targetId) ? null : await db.collection(WORDLE_PLAYERS_COLLECTION)
                    .findOne({ channelId: channel_id, playerId: targetId });
                if (!player) {
                    return respondEphemeral(targetId === id
                        ? "You have no Wordle results yet — play with the group and you are in from tomorrow."
                        : "That player has no Wordle results yet.");
                }
                const statNames = await fetchGuildDisplayNames(env, guild_id);
                return respondEphemeral(formatWordlePlayerStats(player, statNames));
            }

            case "wordle-day": {
                // Nyeste afregnede dag. En dag der lige er læst ind, men hvor
                // afregningen fejlede, har ingen pointtal at vise endnu.
                const day = await db.collection(WORDLE_DAYS_COLLECTION)
                    .findOne({ channelId: channel_id, eloApplied: true }, { sort: { dateKey: -1 } });
                if (!day) return respondEphemeral("No Wordle day has been recorded yet.");

                const dayNames = await fetchGuildDisplayNames(env, guild_id);
                const dayUpdates = withoutBannedWordlePlayers(day.updates, getBannedWordleIds(env));
                return respondEphemeral(formatWordleDay(day, dayUpdates, dayNames).join('\n\n'));
            }

            // --- RANKING OG BRUGER COMMANDS ---

            case "join-ranking":
                const playerJoinCount = await db.collection(PLAYERS_COLLECTION).countDocuments({ playerId: id, channelId: channel_id });
                if (playerJoinCount > 0) return respond("You have already joined the ranking!");

                await db.collection(PLAYERS_COLLECTION).insertOne({ ...newPlayerFields(global_name), playerId: id, channelId: channel_id });
                return respond(`${global_name} has just joined the ranking! To see the ranking you can use the **/single-ranking** or **/double-ranking** commands.`);

            case "single-ranking":
            case "double-ranking":
                const s_settings = await db.collection(SETTINGS_COLLECTION).findOne({ channelId: channel_id });
                if (s_settings?.isBlind) return respond("🙈 **BLIND SEASON ER AKTIV!** 🙈\nRanglisten er skjult indtil sæsonen er slut. Kæmp videre i blinde!");

                const isSingle = name === "single-ranking";
                const sortField = isSingle ? "singleRanking" : "doubleRanking";

                const rows = await db.collection(PLAYERS_COLLECTION).find({ channelId: channel_id }).sort({ [sortField]: -1 }).toArray();
                if (rows.length === 0) return respond("Ingen spillere på ranglisten endnu.");

                const rankNames = await fetchGuildDisplayNames(env, guild_id);
                const rankSeasonId = await currentSeasonId(db, PLAYERS_HISTORY_COLLECTION, channel_id);

                let currentRank = 0;
                let lastElo = -1;
                let playersAtSameElo = 1;

                const printRows = rows.map((row, index) => {
                    const currentScore = isSingle ? row.singleRanking : row.doubleRanking;
                    if (currentScore !== lastElo) {
                        currentRank += playersAtSameElo;
                        if (index === 0) currentRank = 1;
                        playersAtSameElo = 1;
                    } else {
                        playersAtSameElo++;
                    }
                    lastElo = currentScore;

                    const fire = "🔥".repeat(Math.floor(row.winningStreak / 5));
                    const poop = row.losingStreak >= 10 ? `💩` : "";

                    let rankPrefix = `${currentRank}. `;
                    if (currentRank === 1) rankPrefix = `🥇`;
                    else if (currentRank === 2) rankPrefix = `🥈`;
                    else if (currentRank === 3) rankPrefix = `🥉`;

                    return `${rankPrefix}${currentName(rankNames, row.playerId, row.name)}: ${currentScore} ${fire}${poop}`;
                });
                return respond(`🏆 **${isSingle ? "Single" : "Double"} Ranking — Season ${rankSeasonId}** 🏆\n--------------------------------------\n` + printRows.join('\n'));

            case "season-ranking":
                const seasonId = options[0].value;
                const sRows = await db.collection(PLAYERS_HISTORY_COLLECTION).find({ channelId: channel_id, seasonId: seasonId }).sort({ doubleRanking: -1 }).toArray();
                if (sRows.length === 0) return respond(`No ranking data found for season: **${seasonId}**`);

                const sNames = await fetchGuildDisplayNames(env, guild_id);
                const seasonTitle = `🏆 **Ranking for Season: ${seasonId}** 🏆\n--------------------------------------`;
                return respond([seasonTitle, ...formatRankingRows(sRows, "doubleRanking", sNames)].join('\n'));

            case "stats":
                const statSettings = await db.collection(SETTINGS_COLLECTION).findOne({ channelId: channel_id });
                if (statSettings?.isBlind) return respond("🙈 **BLIND SEASON ER AKTIV!** 🙈\nStatistikker er skjult indtil sæsonen er slut!");

                const statRows = await db.collection(PLAYERS_COLLECTION).find({ channelId: channel_id }).toArray();
                const statNames = await fetchGuildDisplayNames(env, guild_id);
                const statSeasonId = await currentSeasonId(db, PLAYERS_HISTORY_COLLECTION, channel_id);
                const statPrint = formatStatsRows(statRows, statNames);
                if (statPrint.length > 0) return respond([`📊 **Stats — Season ${statSeasonId}** 📊`, ...statPrint].join('\n'));
                return respond("There are no statistics yet!");

            // --- MATCHMAKING COMMANDS ---

            case "play-single":
                const sPlayer = await getOrCreatePlayer(db, channel_id, id, global_name);

                const sActive = await db.collection(GAMES_COLLECTION).findOne({
                    status: { $in: ["pending", "started", "result"] }, channelId: channel_id,
                    $or: [{ playerId1: id }, { playerId2: id }, { playerId3: id }, { playerId4: id }]
                });
                if (sActive) return respond(`${global_name} is already in a game or has an open challenge!`);

                await db.collection(GAMES_COLLECTION).insertOne({
                    playerName1: sPlayer.name, playerId1: id, playerName2: null, playerId2: null,
                    playerName3: null, playerId3: null, playerName4: null, playerId4: null,
                    teamElo1: sPlayer.singleRanking, teamElo2: null, status: "pending", type: "single",
                    team1Score: null, team2Score: null, channelId: channel_id,
                });
                return respond(`${global_name} has now created a single game. Someone has to accept the challenge!`);

            case "single-accepted":
                const creatorId = options[0].value;
                if (creatorId === id) return respond("You can't accept your own challenge. Please go find some friends...");

                const challenger = await getOrCreatePlayer(db, channel_id, id, global_name);

                const cActive = await db.collection(GAMES_COLLECTION).findOne({
                    status: { $in: ["pending", "started", "result"] }, channelId: channel_id,
                    $or: [{ playerId1: id }, { playerId2: id }, { playerId3: id }, { playerId4: id }]
                });
                if (cActive) return respond("You are already in a game!");

                const sGame = await db.collection(GAMES_COLLECTION).findOneAndUpdate(
                    { playerId1: creatorId, status: "pending", channelId: channel_id, type: "single" },
                    { $set: { playerName2: challenger.name, playerId2: challenger.playerId, teamElo2: challenger.singleRanking, status: "started" } },
                    { returnDocument: 'after' }
                );
                if (!sGame) return respond("There is no pending single game for that user.");

                const blindSet = await db.collection(SETTINGS_COLLECTION).findOne({ channelId: channel_id });
                return respond(`A single game is created between: \n<@${sGame.playerId1}> (elo: ${blindSet?.isBlind ? "???" : sGame.teamElo1}) \n<@${sGame.playerId2}> (elo: ${blindSet?.isBlind ? "???" : sGame.teamElo2}) \n\nHave a nice game!!`);

            case "play-double":
                const dPlayer = await getOrCreatePlayer(db, channel_id, id, global_name);

                const partnerId = options[0].value;
                if (partnerId === id) return respond("You can not play a game with yourself.");

                const partnerUser = resolvedUser(interaction, partnerId);
                if (!partnerUser) return respond("Could not find your partner.");
                if (partnerUser.bot) return respond("You can not play a game with a bot.");
                const partner = await getOrCreatePlayer(db, channel_id, partnerId, partnerUser.name);

                const dActive = await db.collection(GAMES_COLLECTION).findOne({
                    status: { $in: ["pending", "started", "result"] }, channelId: channel_id,
                    $or: [
                        { playerId1: id }, { playerId2: id }, { playerId3: id }, { playerId4: id },
                        { playerId1: partnerId }, { playerId2: partnerId }, { playerId3: partnerId }, { playerId4: partnerId }
                    ]
                });
                if (dActive) return respond(`Either you or your partner are already in a game!`);

                const teamElo = (dPlayer.doubleRanking + partner.doubleRanking) / 2;
                await db.collection(GAMES_COLLECTION).insertOne({
                    playerName1: dPlayer.name, playerId1: id, playerName2: partner.name, playerId2: partnerId,
                    playerName3: null, playerId3: null, playerName4: null, playerId4: null,
                    teamElo1: teamElo, teamElo2: null, status: "pending", type: "double", channelId: channel_id,
                });

                const dBlind = await db.collection(SETTINGS_COLLECTION).findOne({ channelId: channel_id });
                const dTeamName = await findTeamName(db, channel_id, id, partnerId);
                return respond(`<@${dPlayer.playerId}> and <@${partner.playerId}>${dTeamName ? ` (**${dTeamName}**)` : ""} (elo: ${dBlind?.isBlind ? "???" : teamElo}) have created a game. Now someone else has to accept the challenge!`);

            case "double-accepted":
                const daPlayer = await getOrCreatePlayer(db, channel_id, id, global_name);

                const daPartnerId = options[0].value;
                if (daPartnerId === id) return respond("You can not play a game with yourself.");

                const daPartnerUser = resolvedUser(interaction, daPartnerId);
                if (!daPartnerUser) return respond("Could not find your partner.");
                if (daPartnerUser.bot) return respond("You can not play a game with a bot.");
                const daPartner = await getOrCreatePlayer(db, channel_id, daPartnerId, daPartnerUser.name);

                const daCreatorId = options[1].value;

                const daActive = await db.collection(GAMES_COLLECTION).findOne({
                    status: { $in: ["pending", "started", "result"] }, channelId: channel_id,
                    $or: [
                        { playerId1: id }, { playerId2: id }, { playerId3: id }, { playerId4: id },
                        { playerId1: daPartnerId }, { playerId2: daPartnerId }, { playerId3: daPartnerId }, { playerId4: daPartnerId }
                    ]
                });
                if (daActive) return respond(`Either you or your partner are already in a game!`);

                const daGame = await db.collection(GAMES_COLLECTION).findOneAndUpdate(
                    { $or: [{ playerId1: daCreatorId }, { playerId2: daCreatorId }], status: "pending", channelId: channel_id, type: "double" },
                    { $set: {
                            playerName3: daPlayer.name, playerId3: id, playerName4: daPartner.name, playerId4: daPartnerId,
                            teamElo2: (daPlayer.doubleRanking + daPartner.doubleRanking) / 2, status: "started"
                        }}, { returnDocument: 'after' }
                );
                if (!daGame) return respond("The creator has not created any game to be accepted.");

                const daBlind = await db.collection(SETTINGS_COLLECTION).findOne({ channelId: channel_id });
                const daNames = await getGameTeamNames(db, channel_id, daGame);
                return respond(`A game is created between: \n${teamHeading(1, daNames[1])}: <@${daGame.playerId1}>, <@${daGame.playerId2}> (elo: ${daBlind?.isBlind ? "???" : daGame.teamElo1}) \n${teamHeading(2, daNames[2])}: <@${daGame.playerId3}>, <@${daGame.playerId4}> (elo: ${daBlind?.isBlind ? "???" : daGame.teamElo2}) \n\nHave a nice game!`);

            case "play":
                // Double-random logik
                const prPlayer = await getOrCreatePlayer(db, channel_id, id, global_name);

                const prActive = await db.collection(GAMES_COLLECTION).findOne({
                    status: { $in: ["pending", "started", "result"] }, channelId: channel_id,
                    $or: [{ playerId1: id }, { playerId2: id }, { playerId3: id }, { playerId4: id }]
                });
                if (prActive) return respond("You are already in a game!");

                let prGame = await db.collection(GAMES_COLLECTION).findOne({ type: "double-random", status: "pending", channelId: channel_id });
                if (!prGame) {
                    await db.collection(GAMES_COLLECTION).insertOne({
                        playerName1: prPlayer.name, playerId1: id, playerName2: null, playerId2: null,
                        playerName3: null, playerId3: null, playerName4: null, playerId4: null,
                        teamElo1: null, teamElo2: null, status: "pending", type: "double-random", channelId: channel_id,
                    });
                    return respond(`${global_name} has joined the game! (1/4)\n\n`);
                } else {
                    if (!prGame.playerId1) await db.collection(GAMES_COLLECTION).updateOne({ _id: prGame._id }, { $set: { playerId1: id, playerName1: prPlayer.name } });
                    else if (!prGame.playerId2) await db.collection(GAMES_COLLECTION).updateOne({ _id: prGame._id }, { $set: { playerId2: id, playerName2: prPlayer.name } });
                    else if (!prGame.playerId3) await db.collection(GAMES_COLLECTION).updateOne({ _id: prGame._id }, { $set: { playerId3: id, playerName3: prPlayer.name } });
                    else if (!prGame.playerId4) await db.collection(GAMES_COLLECTION).updateOne({ _id: prGame._id }, { $set: { playerId4: id, playerName4: prPlayer.name } });
                }

                prGame = await db.collection(GAMES_COLLECTION).findOne({ _id: prGame._id });
                if (prGame.playerId1 && prGame.playerId2 && prGame.playerId3 && prGame.playerId4) {
                    const gamePlayers = await db.collection(PLAYERS_COLLECTION).find({
                        playerId: { $in: [prGame.playerId1, prGame.playerId2, prGame.playerId3, prGame.playerId4] }, channelId: channel_id
                    }).toArray();

                    const randomNumbers = getUniqueRandomNumbers();
                    const p1 = gamePlayers[randomNumbers[0]];
                    const p2 = gamePlayers[randomNumbers[1]];
                    const p3 = gamePlayers[randomNumbers[2]];
                    const p4 = gamePlayers[randomNumbers[3]];

                    const tElo1 = (p1.doubleRanking + p2.doubleRanking) / 2;
                    const tElo2 = (p3.doubleRanking + p4.doubleRanking) / 2;

                    await db.collection(GAMES_COLLECTION).updateOne({ _id: prGame._id }, {
                        $set: {
                            playerName1: p1.name, playerId1: p1.playerId, playerName2: p2.name, playerId2: p2.playerId,
                            playerName3: p3.name, playerId3: p3.playerId, playerName4: p4.name, playerId4: p4.playerId,
                            type: "double", status: "started", teamElo1: tElo1, teamElo2: tElo2,
                            // Typen skiftes til "double" så resten af botten (accept, matches-overview)
                            // behandler kampen som en helt normal double. isRandom husker hvor den kom fra,
                            // så kun /play-kampe kan rerolles — ikke dem hvor man selv har valgt makker.
                            isRandom: true, rerollCount: 0,
                        }
                    });

                    const prBlind = await db.collection(SETTINGS_COLLECTION).findOne({ channelId: channel_id });
                    // Kampen er lige blevet skrevet, så holdene slås op ud fra de
                    // fire spillere vi netop har fordelt frem for at læse den igen.
                    const prNames = await getGameTeamNames(db, channel_id, {
                        type: "double",
                        playerId1: p1.playerId, playerId2: p2.playerId,
                        playerId3: p3.playerId, playerId4: p4.playerId
                    });
                    return respond(`${global_name} has joined the game! (4/4)\n\nThe teams are: \n${teamHeading(1, prNames[1])}: <@${p1.playerId}>, <@${p2.playerId}> (elo: ${prBlind?.isBlind ? "???" : tElo1}) \n${teamHeading(2, prNames[2])}: <@${p3.playerId}>, <@${p4.playerId}> (elo: ${prBlind?.isBlind ? "???" : tElo2}) \n\nHave a nice game!`);
                } else {
                    const count = [prGame.playerId1, prGame.playerId2, prGame.playerId3, prGame.playerId4].filter(x => x !== null).length;
                    return respond(`${global_name} has joined the game! (${count}/4)\n\n`);
                }

            case "bet":
                // Væddemål gemmes på selve kampen, så de dør sammen med den hvis den
                // bliver annulleret — og så er de allerede hentet når /accept afregner.
                // Alle svar i /bet er ephemeral: ellers ville Discord vise
                // slash-kommandoens parametre (fx team:1) offentligt i headeren
                // over svaret — også på fejlbeskeder. Så ingen kan se hvilket
                // hold nogen har bettet på, før /accept afslører det.
                const btPlayer = await getOrCreatePlayer(db, channel_id, id, global_name);

                const btTeam = options.find(o => o.name === "team").value;
                const btMatchOption = options.find(o => o.name === "match");
                // Med autocomplete er der ingen faste valg, så Discord tager imod
                // ethvert heltal man selv taster.
                if (btTeam !== 1 && btTeam !== 2) return respondEphemeral("Pick team 1 or team 2.");

                // Der kan sagtens være flere kampe i gang i kanalen, så vi lader
                // brugeren pege på én hvis der er tvivl.
                const btStarted = await db.collection(GAMES_COLLECTION).find(
                    { status: "started", channelId: channel_id }
                ).sort({ _id: 1 }).toArray();
                if (btStarted.length === 0) return respondEphemeral("There is no started match to bet on right now.");

                let btGame = null;
                if (btMatchOption) {
                    btGame = btStarted[btMatchOption.value - 1];
                    if (!btGame) return respondEphemeral(`There is no match number ${btMatchOption.value}. There are ${btStarted.length} started matches.`);
                } else if (btStarted.length === 1) {
                    btGame = btStarted[0];
                } else {
                    const btAll = await fetchTeamNames(db, channel_id,
                        btStarted.flatMap(g => [gamePairKey(g, 1), gamePairKey(g, 2)]));
                    const btList = btStarted.map((g, i) => {
                        const n = teamNamesFrom(btAll, g);
                        return `${i + 1}. ${getTeamLabel(g, 1, n)} - ${getTeamLabel(g, 2, n)}`;
                    });
                    return respondEphemeral(`There are several started matches. Add the match number, for example **/bet team:1 match:2**\n\n${btList.join('\n')}`);
                }

                if ([btGame.playerId1, btGame.playerId2, btGame.playerId3, btGame.playerId4].includes(id)) {
                    return respondEphemeral("You can't bet on a match you are playing in yourself!");
                }
                if (btGame.bettingClosed) return respondEphemeral("The result for that match has already been reported, so betting is closed.");

                const btNames = await getGameTeamNames(db, channel_id, btGame);

                // Filteret gentager status-tjekket, så et væddemål ikke kan snige sig ind
                // i samme øjeblik som resultatet bliver indberettet.
                const btGuard = { _id: btGame._id, status: "started", bettingClosed: { $ne: true } };

                const btPlaced = await db.collection(GAMES_COLLECTION).updateOne(
                    { ...btGuard, "bets.playerId": { $ne: id } },
                    { $push: { bets: { playerId: id, playerName: global_name, team: btTeam, placedAt: new Date() } } }
                );
                if (btPlaced.matchedCount === 1) {
                    // Offentligt: at der er bettet — men ikke på hvad. Privat: holdet.
                    announce(`💰 ${global_name} placed a bet! 🤫`);
                    return respondEphemeral(`💰 You bet on **${teamHeading(btTeam, btNames[btTeam])}** (${getTeamLabel(btGame, btTeam)})! Only you can see this.`);
                }

                const btChanged = await db.collection(GAMES_COLLECTION).updateOne(
                    { ...btGuard, "bets.playerId": id },
                    { $set: { "bets.$.team": btTeam, "bets.$.placedAt": new Date() } }
                );
                if (btChanged.matchedCount === 1) {
                    announce(`💰 ${global_name} moved their bet! 🤫`);
                    return respondEphemeral(`💰 You moved your bet to **${teamHeading(btTeam, btNames[btTeam])}** (${getTeamLabel(btGame, btTeam)})! Only you can see this.`);
                }

                return respondEphemeral("Betting just closed for that match.");
            case "reroll":
                // Blander de 4 spillere i en igangværende random double om til nye hold.
                // bettingClosed sættes af den første /result og bliver stående, også
                // efter /reject og /undo-result. Så kan holdene ikke blandes om på en
                // kamp der allerede er spillet.
                const rrGame = await db.collection(GAMES_COLLECTION).findOne({
                    status: "started", type: "double", isRandom: true, channelId: channel_id, bettingClosed: { $ne: true },
                    $or: [{ playerId1: id }, { playerId2: id }, { playerId3: id }, { playerId4: id }]
                });
                if (!rrGame) return respond("You have no teams to reroll. **/reroll** only works on a started game created with **/play**, and only before a result is reported.");

                if (rrGame.rerollCount >= MAX_REROLLS) return respond(`The teams have already been rerolled ${MAX_REROLLS} times. Time to play!`);

                const rrIds = [rrGame.playerId1, rrGame.playerId2, rrGame.playerId3, rrGame.playerId4];
                const rrPlayers = await db.collection(PLAYERS_COLLECTION).find({
                    playerId: { $in: rrIds }, channelId: channel_id
                }).toArray();

                // Hold rækkefølgen fra kampen, så vi ved hvem der er makkere lige nu.
                const rrMap = new Map(rrPlayers.map(p => [p.playerId, p]));
                const rrCurrent = rrIds.map(pid => rrMap.get(pid));
                if (rrCurrent.some(p => !p)) return respond("One of the players is no longer on the ranking. Use **/cancel** and start a new game.");

                const [rrP1, rrP2, rrP3, rrP4] = getRerolledTeams(rrCurrent);
                const rrElo1 = (rrP1.doubleRanking + rrP2.doubleRanking) / 2;
                const rrElo2 = (rrP3.doubleRanking + rrP4.doubleRanking) / 2;

                // rerollCount i filteret gør skrivningen atomisk: rammer to spillere
                // /reroll samtidig, er der kun én der vinder.
                const rrUpdated = await db.collection(GAMES_COLLECTION).findOneAndUpdate(
                    { _id: rrGame._id, status: "started", rerollCount: rrGame.rerollCount, bettingClosed: { $ne: true } },
                    { $set: {
                            playerName1: rrP1.name, playerId1: rrP1.playerId, playerName2: rrP2.name, playerId2: rrP2.playerId,
                            playerName3: rrP3.name, playerId3: rrP3.playerId, playerName4: rrP4.name, playerId4: rrP4.playerId,
                            teamElo1: rrElo1, teamElo2: rrElo2,
                        },
                        $inc: { rerollCount: 1 }
                    }, { returnDocument: 'after' }
                );
                if (!rrUpdated) return respond("The game changed while the teams were being rerolled. Try **/reroll** again.");

                const rrBlind = await db.collection(SETTINGS_COLLECTION).findOne({ channelId: channel_id });
                // Nye makkerpar, altså også nye holdnavne — eller ingen, hvis de
                // to der nu er endt sammen aldrig har navngivet sig selv.
                const rrNames = await getGameTeamNames(db, channel_id, rrUpdated);
                return respond(`🎲 ${global_name} has rerolled the teams! (${rrUpdated.rerollCount}/${MAX_REROLLS})\n\nThe new teams are: \n${teamHeading(1, rrNames[1])}: <@${rrP1.playerId}>, <@${rrP2.playerId}> (elo: ${rrBlind?.isBlind ? "???" : rrElo1}) \n${teamHeading(2, rrNames[2])}: <@${rrP3.playerId}>, <@${rrP4.playerId}> (elo: ${rrBlind?.isBlind ? "???" : rrElo2}) \n\nHave a nice game!`);

            case "cancel":
                const cGame = await db.collection(GAMES_COLLECTION).findOne({
                    status: { $in: ["pending", "started", "result"] }, channelId: channel_id,
                    $or: [{ playerId1: id }, { playerId2: id }, { playerId3: id }, { playerId4: id }]
                });
                if (!cGame) return respond("You have nothing to cancel.");

                if (cGame.status === "pending" && cGame.type === "double-random") {
                    const pCount = [cGame.playerId1, cGame.playerId2, cGame.playerId3, cGame.playerId4].filter(x => x !== null).length;
                    if (pCount === 1) {
                        await db.collection(GAMES_COLLECTION).updateOne({ _id: cGame._id }, { $set: { status: "cancelled", playerId1: null, playerName1: null }});
                        return respond(`${global_name}'s game has been cancelled.`);
                    } else {
                        const unsetQuery = {};
                        if (cGame.playerId1 === id) { unsetQuery.playerId1 = null; unsetQuery.playerName1 = null; }
                        else if (cGame.playerId2 === id) { unsetQuery.playerId2 = null; unsetQuery.playerName2 = null; }
                        else if (cGame.playerId3 === id) { unsetQuery.playerId3 = null; unsetQuery.playerName3 = null; }
                        else if (cGame.playerId4 === id) { unsetQuery.playerId4 = null; unsetQuery.playerName4 = null; }
                        await db.collection(GAMES_COLLECTION).updateOne({ _id: cGame._id }, { $set: unsetQuery });
                        return respond(`${global_name} have been removed from the game.`);
                    }
                } else {
                    await db.collection(GAMES_COLLECTION).updateOne({ _id: cGame._id }, { $set: { status: "cancelled" }});
                    return respond(`${global_name}'s game has been cancelled.`);
                }

            // Står bevidst ikke i /help. Kun kampe fra /play der blev spillet
            // færdig tæller, og kun med de hold de endte med efter rerolls.
            case "random-teams": {
                const rtSeasonId = options?.find(o => o.name === "season")?.value;
                const rtEnds = await getEloSeasonEnds(db, channel_id);
                const rtCurrent = seasonAt(new Date(), rtEnds);
                if (rtSeasonId !== undefined && (rtSeasonId < 1 || rtSeasonId > rtCurrent)) {
                    return respondEphemeral(`There is no season **${rtSeasonId}**. The current season is **${rtCurrent}**.`);
                }

                const rtGames = (await db.collection(GAMES_COLLECTION)
                    .find({ channelId: channel_id, isRandom: true, status: "ended" }).toArray())
                    .map(g => ({ ...g, seasonId: seasonAt(g._id.getTimestamp(), rtEnds) }));
                const rtNames = await fetchGuildDisplayNames(env, guild_id);
                const rtSeasonLabel = s => `season ${s}${s === rtCurrent ? " (current)" : ""}`;
                const rtGameCount = n => `${n} ${n === 1 ? "game" : "games"}`;

                if (rtSeasonId !== undefined) {
                    const rtInSeason = rtGames.filter(g => g.seasonId === rtSeasonId);
                    return respondEphemeral(formatRandomTeams(
                        `🎲 **Random teams — ${rtSeasonLabel(rtSeasonId)}** 🎲\n${rtGameCount(rtInSeason.length)} with **/play**`,
                        countRandomTeams(rtInSeason), rtNames
                    ));
                }

                const rtPerSeason = [];
                for (let s = 1; s <= rtCurrent; s++) {
                    const n = rtGames.filter(g => g.seasonId === s).length;
                    if (n > 0) rtPerSeason.push(`Season ${s}: ${n}`);
                }
                return respondEphemeral(formatRandomTeams(
                    `🎲 **Random teams — all seasons** 🎲\n${rtGameCount(rtGames.length)} with **/play**` +
                    (rtPerSeason.length > 0 ? ` (${rtPerSeason.join(" · ")})` : "") +
                    `\nSee one season with **/random-teams season:<number>**.`,
                    countRandomTeams(rtGames), rtNames
                ));
            }

            // Den igangværende sæson, en bestemt sæson eller alle. Kampene har
            // intet sæsonnummer, så en sæson går fra den ene /reset-season til den
            // næste — samme grænse som /random-teams bruger.
            case "team-stats": {
                const tsAll = options?.find(o => o.name === "all-seasons")?.value === true;
                const tsPicked = options?.find(o => o.name === "season")?.value;
                if (tsAll && tsPicked !== undefined) {
                    return respondEphemeral("Pick either **season** or **all-seasons**, not both.");
                }
                const tsEnds = await getEloSeasonEnds(db, channel_id);
                const tsCurrent = seasonAt(new Date(), tsEnds);
                if (tsPicked !== undefined && (tsPicked < 1 || tsPicked > tsCurrent)) {
                    return respondEphemeral(`There is no season **${tsPicked}**. The current season is **${tsCurrent}**.`);
                }
                const tsSeasonId = tsAll ? null : (tsPicked ?? tsCurrent);

                // Afsluttede sæsoner er offentlige; alt der rører den igangværende er skjult.
                if (tsSeasonId === null || tsSeasonId === tsCurrent) {
                    const tsSettings = await db.collection(SETTINGS_COLLECTION).findOne({ channelId: channel_id });
                    if (tsSettings?.isBlind) return respond("🙈 **BLIND SEASON ER AKTIV!** 🙈\nStatistikker er skjult indtil sæsonen er slut!");
                }

                const tsGames = await db.collection(GAMES_COLLECTION).find({
                    channelId: channel_id, type: "double", status: "ended",
                    ...(tsSeasonId === null ? {} : seasonGameIdFilter(tsSeasonId, tsEnds))
                }).toArray();
                const tsScope = teamStatsScope(tsSeasonId, tsCurrent);

                const tsStats = computeTeamStats(tsGames);
                const tsLive = await fetchGuildDisplayNames(env, guild_id);
                const tsNameOf = pid => currentName(tsLive, pid,
                    tsStats.storedNames.get(pid) ?? resolvedUser(interaction, pid)?.name ?? "Unknown player");
                const tsTeamNames = await fetchTeamNames(db, channel_id, [...tsStats.pairs.keys()]);

                const tsPlayerId = options?.find(o => o.name === "player")?.value;
                return respond(tsPlayerId
                    ? formatPlayerTeamStats(tsStats, tsScope, tsPlayerId, tsNameOf, tsTeamNames)
                    : formatTeamStats(tsStats, tsScope, tsNameOf, tsTeamNames));
            }

            // --- HOLDNAVNE ---

            case "set-team-name": {
                const tnMateId = options.find(o => o.name === "teammate").value;
                if (tnMateId === id) return respond("You can not be your own teammate.");

                // Samme krav som /play-double: et holdnavn hører til to spillere
                // der faktisk kan spille sammen i kanalen.
                const tnPlayers = await db.collection(PLAYERS_COLLECTION)
                    .find({ playerId: { $in: [id, tnMateId] }, channelId: channel_id }).toArray();
                if (!tnPlayers.some(p => p.playerId === id)) return respond("You have not joined the ranking yet.");
                if (!tnPlayers.some(p => p.playerId === tnMateId)) return respond("Your teammate has not joined the ranking yet.");

                // Der er ingen rettighedstjek: man navngiver det hold man selv er
                // den ene halvdel af, så det at være et af de to medlemmer følger
                // af selve kommandoen.
                const tnPairKey = teamPairKey(id, tnMateId);
                const tnRaw = options.find(o => o.name === "name")?.value;

                if (tnRaw === undefined) {
                    const tnCleared = await db.collection(TEAMS_COLLECTION)
                        .findOneAndDelete({ channelId: channel_id, pairKey: tnPairKey });
                    if (!tnCleared) return respond(`<@${id}> and <@${tnMateId}> don't have a team name in this channel.`);
                    return respond(`🏷️ <@${id}> and <@${tnMateId}> are no longer known as **${tnCleared.name}**.`);
                }

                const tnName = normalizeTeamName(tnRaw);
                if (tnName.error) return respond(`❌ ${tnName.error}`);

                await ensureTeamIndexes(db);
                try {
                    await db.collection(TEAMS_COLLECTION).updateOne(
                        { channelId: channel_id, pairKey: tnPairKey },
                        { $set: {
                            name: tnName.name, nameKey: tnName.nameKey, setBy: id,
                            playerIds: [id, tnMateId].sort(), updatedAt: new Date()
                        } },
                        { upsert: true }
                    );
                } catch (err) {
                    // Det unikke indeks på (kanal, nameKey) ER reglen om at to hold
                    // ikke kan hedde det samme — ikke en læsning inden skrivningen,
                    // som to samtidige omdøbninger kunne slippe forbi.
                    if (err.code === 11000) return respond(`**${tnName.name}** is already taken by another team in this channel.`);
                    throw err;
                }
                return respond(`🏷️ <@${id}> and <@${tnMateId}> are now known as **${tnName.name}**!`);
            }

            case "team-name": {
                const tvMateId = options.find(o => o.name === "teammate").value;
                if (tvMateId === id) return respondEphemeral("You can not be your own teammate.");

                const tvName = await findTeamName(db, channel_id, id, tvMateId);
                if (!tvName) return respondEphemeral(`You and <@${tvMateId}> don't have a team name in this channel yet. Set one with **/set-team-name**.`);
                return respondEphemeral(`🏷️ You and <@${tvMateId}> are known as **${tvName}**.`);
            }

            case "team-list": {
                const tlTeams = await db.collection(TEAMS_COLLECTION).find({ channelId: channel_id }).toArray();
                if (tlTeams.length === 0) return respondEphemeral("No teams have been named in this channel yet. Set one with **/set-team-name**.");

                const tlIds = [...new Set(tlTeams.flatMap(t => t.playerIds))];
                const tlPlayers = await db.collection(PLAYERS_COLLECTION)
                    .find({ playerId: { $in: tlIds }, channelId: channel_id }).toArray();
                const tlStored = new Map(tlPlayers.map(p => [p.playerId, p.name]));
                const tlLive = await fetchGuildDisplayNames(env, guild_id);

                const tlRows = tlTeams
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map(t => `**${t.name}** — ${t.playerIds
                        .map(pid => currentName(tlLive, pid, tlStored.get(pid) ?? `<@${pid}>`))
                        .join(' & ')}`);

                // Discord afviser beskeder over 2000 tegn, så en meget lang liste
                // skæres af frem for at forsvinde helt.
                const tlShown = tlRows.slice(0, 40);
                const tlRest = tlRows.length - tlShown.length;
                return respondEphemeral(`🏷️ **Teams in this channel**\n${tlShown.join('\n')}` +
                    (tlRest > 0 ? `\n\n…and ${tlRest} more.` : ""));
            }

            // --- RESULTS OG ELO BEREGNING ---

            case "result":
                const team1Score = options.find(o => o.name === "team_1_score").value;
                const team2Score = options.find(o => o.name === "team_2_score").value;
                let fTeam1 = team1Score > team2Score ? 1 : (team1Score === team2Score ? 0.5 : 0);
                let fTeam2 = team1Score > team2Score ? 0 : (team1Score === team2Score ? 0.5 : 1);

                const rGame = await db.collection(GAMES_COLLECTION).findOneAndUpdate(
                    { status: "started", channelId: channel_id, $or: [{ playerId1: id }, { playerId2: id }, { playerId3: id }, { playerId4: id }] },
                    // bettingClosed bliver aldrig sat tilbage af /reject. Ellers kunne man
                    // indberette et resultat, se det, afvise det og så vædde bagefter.
                    { $set: { team1Score: fTeam1, team2Score: fTeam2, status: "result", bettingClosed: true } },
                    { returnDocument: 'after' }
                );
                if (!rGame) return respond("You have not participated in any started game.");

                if (rGame.type === "single") {
                    return respond(`Result reported by ${global_name}: \n\n${rGame.playerName1}: ${fTeam1}\n${rGame.playerName2}: ${fTeam2}\n\nTo accept the result type: **/accept**\nTo reject the result type: **/reject**`);
                } else {
                    const rNames = await getGameTeamNames(db, channel_id, rGame);
                    return respond(`Result reported by ${global_name}: \n\n${teamHeading(1, rNames[1])}: ${rGame.playerName1}, ${rGame.playerName2}: ${fTeam1}\n${teamHeading(2, rNames[2])}: ${rGame.playerName3}, ${rGame.playerName4}: ${fTeam2}\n\nTo accept the result type: **/accept**\nTo reject the result type: **/reject**`);
                }

            case "reject":
                const rejGame = await db.collection(GAMES_COLLECTION).findOneAndUpdate(
                    { status: "result", channelId: channel_id, $or: [{ playerId1: id }, { playerId2: id }, { playerId3: id }, { playerId4: id }] },
                    { $set: { status: "started", team1Score: null, team2Score: null } }
                );
                if (!rejGame) return respond(await explainMissingResult(db, channel_id, "reject"));
                return respond(`${global_name} has *rejected* the result. Type in a new result to be accepted.`);

            case "accept":
                const accBlindSet = await db.collection(SETTINGS_COLLECTION).findOne({ channelId: channel_id });
                const isAccBlind = accBlindSet?.isBlind ?? false;

                // Atomically claim the game so concurrent /accept calls can't commit the result twice.
                const aGame = await db.collection(GAMES_COLLECTION).findOneAndUpdate(
                    { status: "result", channelId: channel_id, $or: [{ playerId1: id }, { playerId2: id }, { playerId3: id }, { playerId4: id }] },
                    { $set: { status: "ended", acceptedAt: new Date() } },
                    { returnDocument: "before" }
                );
                if (!aGame) return respond(await explainMissingResult(db, channel_id, "accept"));

                const t1Diff = calculateEloRatingDifference(aGame.teamElo1, aGame.teamElo2, aGame.team1Score, K);
                const t2Diff = calculateEloRatingDifference(aGame.teamElo2, aGame.teamElo1, aGame.team2Score, K);

                let accMessage = "The result has been accepted! \n\n";
                if (isAccBlind) accMessage += "🙈 Pointene er blevet opdateret i skyggerne... Ingen ved hvor meget I vandt eller tabte!\n";

                // Single og double adskiller sig kun ved hvilket ratingfelt der rykker,
                // og hvem der står på hvilket hold.
                const accField = aGame.type === "single" ? "singleRanking" : "doubleRanking";
                const accLabel = aGame.type === "single" ? "Elo" : "rating";
                const accTeams = aGame.type === "single"
                    ? [[aGame.playerId1], [aGame.playerId2]]
                    : [[aGame.playerId1, aGame.playerId2], [aGame.playerId3, aGame.playerId4]];

                const accPlayers = await db.collection(PLAYERS_COLLECTION)
                    .find({ playerId: { $in: accTeams.flat() }, channelId: channel_id }).toArray();
                const accMap = new Map(accPlayers.map(p => [p.playerId, p]));

                // Alle spillere opdateres i ét kald. Fire sekventielle updateOne var fire
                // rundture — og fire steder hvor det ene hold kunne nå at få point uden
                // at det andet gjorde, hvis kaldet døde undervejs.
                const accOps = [];
                const accSettled = [];
                accTeams.forEach((teamIds, index) => {
                    const diff = index === 0 ? t1Diff : t2Diff;
                    const score = index === 0 ? aGame.team1Score : aGame.team2Score;
                    for (const pid of teamIds) {
                        const p = accMap.get(pid);
                        if (!p) continue; // spilleren er væk, fx efter /reset-season
                        accOps.push({ updateOne: {
                            filter: { playerId: pid, channelId: channel_id },
                            update: buildRatingUpdate(accField, diff, score)
                        }});
                        accSettled.push({
                            playerId: pid, diff, score,
                            winningStreak: p.winningStreak ?? 0, losingStreak: p.losingStreak ?? 0
                        });
                        if (!isAccBlind) accMessage += `Updated ${accLabel} for ${p.name}: ${p[accField]} -> ${p[accField] + diff} (${diff})\n`;
                    }
                });
                if (accOps.length > 0) await db.collection(PLAYERS_COLLECTION).bulkWrite(accOps);

                // Kun væddemålslinjerne nævner holdnavne, og de fleste kampe har
                // ingen væddemål — så opslaget springes over når der ikke er nogen.
                const accTeamNames = aGame.bets?.length ? await getGameTeamNames(db, channel_id, aGame) : null;
                const { summary: betSummary, payouts: betPayouts } =
                    await settleBets(db, aGame, t1Diff, t2Diff, channel_id, isAccBlind, accTeamNames);
                if (betSummary) accMessage += `\n${betSummary}`;

                // Det /undo-result skal trække tilbage. Skrives først når pointene er
                // flyttet: en afregning der mangler, kan /undo-result afvise, mens en der
                // nævner point som aldrig blev flyttet, ville trække dem fra alligevel.
                await db.collection(GAMES_COLLECTION).updateOne(
                    { _id: aGame._id },
                    { $set: { settlement: { field: accField, players: accSettled, bets: betPayouts, isBlind: isAccBlind } } }
                );

                return respond(accMessage);

            // Fortryder spillerens senest accepterede kamp: pointene, sejre og
            // nederlag, streaks og væddemål trækkes tilbage, og kampen står igen
            // som startet, så det rigtige resultat kan indberettes.
            case "undo-result": {
                const games = db.collection(GAMES_COLLECTION);
                const players = db.collection(PLAYERS_COLLECTION);
                const refuse = msg => ({ refused: msg });

                // Alt fra opslagene til tilbageføringen sker i én transaktion. Kampen
                // bliver først synlig som startet sammen med pointene, så den ikke kan
                // accepteres igen med de gamle point stadig givet, og et sæsonskifte
                // undervejs giver en skrivekonflikt i stedet for at slette de spillere
                // pointene skulle tilbage til.
                const undo = async session => {
                    const uGame = await games.findOne(
                        { status: "ended", channelId: channel_id, ...involving([id]) },
                        { sort: { acceptedAt: -1, _id: -1 }, session }
                    );
                    if (!uGame) return refuse("You have no accepted game to undo.");
                    if (!uGame.acceptedAt) return refuse("Your last game was accepted before **/undo-result** existed, so it can't be undone.");
                    if (!uGame.settlement) return refuse("The points for your last game were never fully recorded, so it can't be undone.");

                    const uIds = gamePlayerIds(uGame);
                    // Hvem i kampen der står i vejen, med den der skrev /undo-result først.
                    const blocker = other => [id, ...uIds].find(pid => gamePlayerIds(other).includes(pid));
                    const who = (pid, verbForYou, verbForThem) =>
                        pid === id ? `You ${verbForYou}` : `${gamePlayerName(uGame, pid)} ${verbForThem}`;

                    const seasonEnd = (await getEloSeasonEnds(db, channel_id, session)).at(-1)?.endedAt;
                    if (seasonEnd && uGame.acceptedAt < seasonEnd) {
                        return refuse("Your last game belongs to a season that has ended, so it can't be undone.");
                    }

                    // Streaks sættes tilbage til hvad de var før kampen. Det holder kun
                    // så længe kampen er den seneste for alle i den.
                    const later = await games.findOne({
                        _id: { $ne: uGame._id }, status: "ended", channelId: channel_id,
                        acceptedAt: { $gt: uGame.acceptedAt }, ...involving(uIds)
                    }, { session });
                    if (later) return refuse(`${who(blocker(later), "have", "has")} finished another game since, so this one can no longer be undone.`);

                    const busy = await games.findOne({
                        status: { $in: ["pending", "started", "result"] }, channelId: channel_id, ...involving(uIds)
                    }, { session });
                    if (busy) return refuse(`${who(blocker(busy), "are", "is")} in another game right now. Finish or **/cancel** it before undoing.`);

                    const claimed = await games.updateOne(
                        { _id: uGame._id, status: "ended", acceptedAt: uGame.acceptedAt },
                        {
                            $set: { status: "started", team1Score: null, team2Score: null },
                            $unset: { acceptedAt: "", settlement: "", betsSettled: "" }
                        },
                        { session }
                    );
                    if (claimed.modifiedCount === 0) return refuse("That game has just been undone by someone else.");

                    const { field, players: settled, bets } = uGame.settlement;
                    const before = new Map((await players
                        .find({ channelId: channel_id, playerId: { $in: [...settled, ...bets].map(e => e.playerId) } }, { session })
                        .toArray()).map(p => [p.playerId, p]));

                    const ops = [
                        ...settled.map(entry => ({ updateOne: {
                            filter: { playerId: entry.playerId, channelId: channel_id },
                            update: buildRatingUndo(field, entry)
                        }})),
                        ...bets.map(bet => ({ updateOne: {
                            filter: { playerId: bet.playerId, channelId: channel_id },
                            update: { $inc: { [field]: -bet.payout } }
                        }}))
                    ];
                    if (ops.length > 0) await players.bulkWrite(ops, { session });
                    return { game: uGame, before };
                };

                const session = client.startSession();
                let outcome;
                try {
                    await session.withTransaction(async () => { outcome = await undo(session); });
                } finally {
                    await session.endSession();
                }
                if (outcome.refused) return respond(outcome.refused);

                const { game: uGame, before: uBefore } = outcome;
                const { field: uField, players: uPlayers, bets: uBets, isBlind: uBlind } = uGame.settlement;
                const uLabel = uField === "singleRanking" ? "Elo" : "rating";
                const uTeamNames = uGame.type === "single" ? null : await getGameTeamNames(db, channel_id, uGame);
                const uMatch = uGame.type === "single"
                    ? `${uGame.playerName1} vs ${uGame.playerName2}`
                    : `${teamHeading(1, uTeamNames[1])} (${uGame.playerName1}, ${uGame.playerName2}) vs ` +
                      `${teamHeading(2, uTeamNames[2])} (${uGame.playerName3}, ${uGame.playerName4})`;

                // Blind afgøres af hvordan kampen blev afregnet, ikke af indstillingen
                // nu: ellers ville en undo efter blind season afsløre de skjulte point.
                let uMessage = `↩️ ${global_name} has *undone* the result of ${uMatch}.\n\n`;
                if (uBlind) {
                    uMessage += "🙈 The points went back in the shadows...\n";
                } else {
                    for (const entry of uPlayers) {
                        const p = uBefore.get(entry.playerId);
                        if (p) uMessage += `Reverted ${uLabel} for ${p.name}: ${p[uField]} -> ${p[uField] - entry.diff} (${-entry.diff})\n`;
                    }
                    if (uBets.length > 0) {
                        uMessage += "\n**BETS**\n" + uBets.map(bet =>
                            `${bet.playerName}'s bet on ${teamHeading(bet.team, uTeamNames?.[bet.team])} taken back: ` +
                            `${bet.payout > 0 ? "-" : "+"}${Math.abs(bet.payout)} elo`).join('\n') + "\n";
                    }
                }
                return respond(uMessage + "\nThe game is back on. Report the correct result with **/result**.");
            }

            case "matches-overview":
                const matches = await db.collection(GAMES_COLLECTION).find({
                    status: { $in: ["pending", "started", "result"] }, channelId: channel_id
                }).toArray();

                if (matches.length === 0) return respond("No pending, started or resulting matches!");

                // Alle kampes holdnavne i ét opslag, så oversigten ikke koster et
                // opslag pr. kamp. Et hold der ikke er fyldt op endnu har ingen
                // nøgle, og står derfor bare med spillerne.
                const moKeyed = await fetchTeamNames(db, channel_id,
                    matches.flatMap(m => [gamePairKey(m, 1), gamePairKey(m, 2)]));
                const moDouble = (m, i) => {
                    const names = teamNamesFrom(moKeyed, m);
                    const side = (team, a, b) => {
                        const players = `${a || "TBA"}, ${b || "TBA"}`;
                        return names[team] ? `${names[team]} (${players})` : players;
                    };
                    return `${i + 1}. ${side(1, m.playerName1, m.playerName2)} - ${side(2, m.playerName3, m.playerName4)}`;
                };

                let moMessage = "";
                const pending = matches.filter(m => m.status === "pending");
                if (pending.length > 0) {
                    moMessage += "**PENDING MATCHES**\n";
                    const pSingles = pending.filter(m => m.type === "single");
                    if (pSingles.length > 0) {
                        moMessage += "**SINGLES:**\n" + pSingles.map((m, i) => `${i+1}. ${m.playerName1} - ${m.playerName2 || "TBA"}`).join('\n') + "\n\n";
                    }
                    const pDoubles = pending.filter(m => m.type === "double");
                    if (pDoubles.length > 0) {
                        moMessage += "**DOUBLES:**\n" + pDoubles.map(moDouble).join('\n') + "\n\n";
                    }
                    const pRandom = pending.filter(m => m.type === "double-random");
                    if (pRandom.length > 0) {
                        moMessage += "**DOUBLES RANDOM:**\n";
                        const m = pRandom[0];
                        if (m.playerId1) moMessage += `${m.playerName1}\n`;
                        if (m.playerId2) moMessage += `${m.playerName2}\n`;
                        if (m.playerId3) moMessage += `${m.playerName3}\n`;
                        if (m.playerId4) moMessage += `${m.playerName4}\n`;
                        moMessage += "\n";
                    }
                }

                const started = matches.filter(m => m.status === "started");
                if (started.length > 0) {
                    moMessage += "**STARTED MATCHES**\n";
                    const sSingles = started.filter(m => m.type === "single");
                    if (sSingles.length > 0) moMessage += "**SINGLES:**\n" + sSingles.map((m, i) => `${i+1}. ${m.playerName1} - ${m.playerName2}`).join('\n') + "\n\n";
                    const sDoubles = started.filter(m => m.type === "double");
                    if (sDoubles.length > 0) moMessage += "**DOUBLES:**\n" + sDoubles.map(moDouble).join('\n') + "\n\n";
                }

                const results = matches.filter(m => m.status === "result");
                if (results.length > 0) {
                    moMessage += "**MISSING RESULTS (Awaiting Accept)**\n";
                    const rSingles = results.filter(m => m.type === "single");
                    if (rSingles.length > 0) moMessage += "**SINGLES:**\n" + rSingles.map((m, i) => `${i+1}. ${m.playerName1} - ${m.playerName2}`).join('\n') + "\n\n";
                    const rDoubles = results.filter(m => m.type === "double");
                    if (rDoubles.length > 0) moMessage += "**DOUBLES:**\n" + rDoubles.map(moDouble).join('\n') + "\n\n";
                }

                return respond(moMessage);

            case "help":
                return respond(helpMessage(env));

            default:
                return respond(`Command not implemented yet: ${name}`);
        }

    } finally {
        // Databasen lukkes sikkert
        await client.close();
    }
}

// --- Hjælp ---

// Hele /help er én besked, så den skal holde sig under Discords grænse på 2000
// tegn. test/reply.mjs måler den med og uden kanal-links.
export function helpMessage(env) {
    return "**HOW TO PLAY**\n" +
        `You join the ranking when you first play or bet, or right away with **/join-ranking**.\n\n` +
        "**SINGLE**\n" +
        `Start: **/play-single**. Accept: **/single-accepted** and add the creator.\n\n` +
        "**DOUBLE**\n" +
        `Start: **/play-double** and add your partner. Accept: **/double-accepted** and add your partner and the creator.\n\n` +
        "**DOUBLE RANDOM**\n" +
        `Start: **/play**. The game starts when 4 players join.\n` +
        `Don't like the teams? Type: **/reroll** (max ${MAX_REROLLS} times per game).\n\n` +
        "**GAMES**\n" +
        `Report: **/result**. Accept: **/accept**. Wrong result accepted? **/undo-result**.\n\n` +
        "**BETTING**\n" +
        `Not playing? Bet on a team with **/bet**. You win or lose ${BET_SHARE * 100}% of what that team gets (at least ${BET_MINIMUM}).\n` +
        `Betting closes as soon as the result is reported.\n\n` +
        "**TEAM NAMES**\n" +
        `Name your team with a teammate: **/set-team-name** (leave *name* out to clear it). Only you two can rename it, and it only counts in this channel.\n` +
        `See one team: **/team-name**. See them all: **/team-list**.\n\n` +
        "**RANKING**\n" +
        `See rankings: **/single-ranking** or **/double-ranking**.\n` +
        `Team stats: **/team-stats** — add *player* for someone's best partner, nemesis and bets, *season* or *all-seasons* for another period.\n\n` +
        "**RNGDLE**\n" +
        (env.RNGDLE_CHANNEL_ID
            ? `Over in <#${env.RNGDLE_CHANNEL_ID}> you get one roll a day with **/roll** — a random number scored on how interesting it is.\n`
            : `One roll a day with **/roll** — a random number scored on how interesting it is.\n`) +
        `**/roll-ranking** shows the all-time EP standings — pick **board** for the highest or lowest rolls ever, or today's field.\n` +
        `**/roll-stats** shows a player's rolls, EP, wins, best and lowest roll, and biggest badge.\n` +
        `**/roll-history** lists a player's rolls newest first, each ranked against every roll ever.\n\n` +
        "**WORDLE**\n" +
        (env.WORDLE_CHANNEL_ID
            ? `Play Wordle in <#${env.WORDLE_CHANNEL_ID}> — nothing to type, the bot reads the Wordle app's morning post.\n`
            : `Play Wordle with the group — nothing to type, the bot reads the Wordle app's morning post.\n`) +
        `Every day is a mini tournament: everyone against everyone, fewest guesses wins, **X/6** loses to all who solved it.\n` +
        `**/wordle-ranking** shows the standings — pick **season** to see a past one. **/wordle-stats** a player's numbers, **/wordle-day** the latest results, **/wordle-seasons** every season so far.`;
}

// --- Spillere ---

// En ny spiller på ranglisten. playerId og channelId kommer fra opslaget.
function newPlayerFields(name) {
    return {
        name, singleRanking: 1000, doubleRanking: 1000,
        wins: 0, loses: 0, winningStreak: 0, losingStreak: 0, admin: false,
    };
}

// Man kommer på ranglisten første gang man spiller, vædder eller bliver valgt
// som makker i en double. /join-ranking er til dem der vil stå på listen uden
// at have spillet. $setOnInsert rører ikke en spiller der allerede er med.
async function getOrCreatePlayer(db, channelId, playerId, name) {
    return db.collection(PLAYERS_COLLECTION).findOneAndUpdate(
        { playerId, channelId },
        { $setOnInsert: newPlayerFields(name) },
        { upsert: true, returnDocument: 'after' }
    );
}

// --- Navne ---

// Discord har tre navne pr. bruger: serverspecifikt nick, globalt visningsnavn og
// det unikke username. Vi vil have det folk hedder i kanalen, så nick vinder.
function memberDisplayName(member) {
    return member.nick || member.user.global_name || member.user.username;
}

// En bruger fra en kommando-option, fx makkeren i /play-double. Discord sender
// brugeren og medlemskabet i kanalens server hver for sig i data.resolved.
export function resolvedUser(interaction, userId) {
    const user = interaction.data.resolved?.users?.[userId];
    if (!user) return null;
    const member = interaction.data.resolved?.members?.[userId];
    return { bot: Boolean(user.bot), name: memberDisplayName({ ...member, user }) };
}

// Ranglisterne viser hvad folk hedder LIGE NU. Navnet på spilleren i databasen er
// et øjebliksbillede fra /join-ranking (eller fra rullet), så en der har skiftet
// nick siden ville ellers stå med sit gamle navn for evigt. Interaktionen rummer
// kun medlemmet for den der kørte kommandoen, så resten hentes her — ét kald
// dækker hele listen, uanset hvor mange der står på den.
//
// Kræver at GUILD_MEMBERS-intenten er slået til på applikationen i Discords
// developer portal; uden den svarer Discord 403. Fejler opslaget — af den eller
// enhver anden grund — falder visningen tilbage til de gemte navne, så en
// rangliste aldrig udebliver bare fordi navneopslaget ikke lykkedes.
async function fetchGuildDisplayNames(env, guildId) {
    if (!env.DISCORD_BOT_TOKEN || !guildId) return null;

    // 1000 er Discords maksimum for ét kald. Flere medlemmer end det kræver
    // paginering, men så er vi milevidt fra den vennegruppe botten er bygget til.
    const res = await fetch(
        `https://discord.com/api/v10/guilds/${guildId}/members?limit=1000`,
        { headers: { "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}` } }
    );
    if (!res.ok) {
        console.log(`Kunne ikke hente servermedlemmer (${res.status}) — viser de gemte navne i stedet`);
        return null;
    }

    const members = await res.json();
    return new Map(members.map(m => [m.user.id, memberDisplayName(m)]));
}

// Kanalen kender sin server. Bruges kun af cron-annonceringen, som ikke har en
// interaktion at læse guild_id af.
async function fetchChannelGuildId(env, channelId) {
    const res = await fetch(`https://discord.com/api/v10/channels/${channelId}`, {
        headers: { "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}` }
    });
    if (!res.ok) {
        console.log(`Kunne ikke slå kanalens server op (${res.status})`);
        return null;
    }
    return (await res.json()).guild_id;
}

// Faldt opslaget fra, eller har spilleren forladt serveren, står det gemte navn
// tilbage — det er stadig bedre end en tom plads på ranglisten.
function currentName(names, playerId, stored) {
    return names?.get(playerId) ?? stored;
}

// Samme opslag for RNGdle-boardene, hvor formateringen læser navnet af selve
// rækken. playerId ligger i _id på den samlede stilling og i playerId på rullene.
function withCurrentNames(entries, names, idOf = e => e.playerId) {
    if (!names) return entries;
    return entries.map(e => ({ ...e, name: currentName(names, idOf(e), e.name) }));
}

// --- Holdnavne ---

// Et hold ER de to spillere, ikke en rækkefølge: (a, b) og (b, a) skal give
// samme nøgle, ellers ville makkerparret ende med to navne alt efter hvem der
// skrev kommandoen. Nøglen er en streng frem for et array, fordi et unikt indeks
// på et array-felt også matcher på enkeltelementer og ikke kun på hele arrayet.
export function teamPairKey(playerIdA, playerIdB) {
    return [playerIdA, playerIdB].sort().join('|');
}

// Navnet havner midt i en offentlig besked, så det må hverken kunne pinge nogen
// (@everyone, @here, @bruger) eller rode med den omkringliggende markdown.
const TEAM_NAME_FORBIDDEN = /[@*_~`|\\#]/;
const TEAM_NAME_MIN = 2;
const TEAM_NAME_MAX = 40;

// Giver enten { name, nameKey } eller { error } med en besked der kan sendes
// direkte videre til brugeren.
export function normalizeTeamName(raw) {
    // Linjeskift og dobbelte mellemrum ville trække holdlinjen fra hinanden i
    // kampbeskeden, så al whitespace koges ned til ét mellemrum.
    const name = (raw ?? "").replace(/\s+/g, ' ').trim();
    if (name.length < TEAM_NAME_MIN) return { error: `A team name has to be at least ${TEAM_NAME_MIN} characters.` };
    if (name.length > TEAM_NAME_MAX) return { error: `A team name can be at most ${TEAM_NAME_MAX} characters.` };
    if (TEAM_NAME_FORBIDDEN.test(name)) return { error: "A team name can't contain @ * _ ~ ` | \\ or #." };
    // Navnet vises præcis som skrevet, men to hold i samme kanal må ikke kunne
    // hedde det samme bortset fra store og små bogstaver.
    return { name, nameKey: name.toLowerCase() };
}

// Nummeret bliver stående foran navnet. Det er nummeret /result og /bet peger
// på, så et hold der KUN stod med sit navn ville efterlade folk uden reference.
export function teamHeading(teamNumber, teamName) {
    return teamName ? `Team ${teamNumber} — ${teamName}` : `Team ${teamNumber}`;
}

// Ét navn pr. makkerpar og ét navn pr. kanal. Begge regler håndhæves af de
// unikke indekser frem for af en læsning først, så to samtidige omdøbninger ikke
// kan snige det samme navn ind to gange. Sikres én gang pr. isolate, som
// rulindekset.
let teamIndexesEnsured = null;
function ensureTeamIndexes(db) {
    if (!teamIndexesEnsured) {
        teamIndexesEnsured = db.collection(TEAMS_COLLECTION).createIndexes([
            { key: { channelId: 1, pairKey: 1 }, unique: true },
            { key: { channelId: 1, nameKey: 1 }, unique: true }
        ]).catch(err => { teamIndexesEnsured = null; throw err; });
    }
    return teamIndexesEnsured;
}

// Nøglen for det ene hold i en kamp — null hvis holdet ikke er samlet endnu,
// eller hvis kampen er en single, hvor der ikke er noget makkerpar at navngive.
function gamePairKey(game, team) {
    if (!game || game.type === "single") return null;
    const [a, b] = team === 1 ? [game.playerId1, game.playerId2] : [game.playerId3, game.playerId4];
    return a && b ? teamPairKey(a, b) : null;
}

// Slår navnene op for et vilkårligt antal makkerpar på én gang. Oversigter over
// flere kampe ville ellers koste et opslag pr. kamp.
async function fetchTeamNames(db, channelId, pairKeys) {
    const wanted = [...new Set(pairKeys.filter(Boolean))];
    if (wanted.length === 0) return new Map();
    const docs = await db.collection(TEAMS_COLLECTION)
        .find({ channelId, pairKey: { $in: wanted } }).toArray();
    return new Map(docs.map(d => [d.pairKey, d.name]));
}

// { 1: navn|null, 2: navn|null } — formen alle kampbeskederne forventer.
function teamNamesFrom(names, game) {
    return {
        1: names.get(gamePairKey(game, 1)) ?? null,
        2: names.get(gamePairKey(game, 2)) ?? null
    };
}

async function getGameTeamNames(db, channelId, game) {
    const names = await fetchTeamNames(db, channelId, [gamePairKey(game, 1), gamePairKey(game, 2)]);
    return teamNamesFrom(names, game);
}

async function findTeamName(db, channelId, playerIdA, playerIdB) {
    const key = teamPairKey(playerIdA, playerIdB);
    return (await fetchTeamNames(db, channelId, [key])).get(key) ?? null;
}

// --- Resultater ---

// Ratingen skrives med $inc frem for læs-og-skriv, så to kampe der afregnes
// samtidig ikke kan overskrive hinandens point. Uafgjort (0.5) rykker kun
// ratingen — hverken sejre, nederlag eller streaks tæller den med.
export function buildRatingUpdate(ratingField, diff, score) {
    const update = { $inc: { [ratingField]: diff } };
    if (score === 1) {
        update.$inc.winningStreak = 1;
        update.$inc.wins = 1;
        update.$set = { losingStreak: 0 };
    } else if (score === 0) {
        update.$inc.losingStreak = 1;
        update.$inc.loses = 1;
        update.$set = { winningStreak: 0 };
    }
    return update;
}

// Det modsatte af buildRatingUpdate, ud fra det /accept gemte på kampen.
// Streaks kan ikke tælles tilbage (en sejr nulstiller nederlagsstimen), så de
// sættes til hvad de var før kampen. Uafgjort rørte dem ikke.
export function buildRatingUndo(ratingField, entry) {
    const update = { $inc: { [ratingField]: -entry.diff } };
    if (entry.score === 1) update.$inc.wins = -1;
    else if (entry.score === 0) update.$inc.loses = -1;
    if (entry.score !== 0.5) {
        update.$set = { winningStreak: entry.winningStreak, losingStreak: entry.losingStreak };
    }
    return update;
}

const GAME_PLAYER_FIELDS = ["playerId1", "playerId2", "playerId3", "playerId4"];

function gamePlayerIds(game) {
    return GAME_PLAYER_FIELDS.map(f => game[f]).filter(Boolean);
}

function gamePlayerName(game, playerId) {
    const i = GAME_PLAYER_FIELDS.findIndex(f => game[f] === playerId);
    return i === -1 ? "Someone" : game[`playerName${i + 1}`];
}

// Mongo-filter på kampe hvor mindst én af spillerne er med.
function involving(playerIds) {
    return { $or: GAME_PLAYER_FIELDS.map(f => ({ [f]: { $in: playerIds } })) };
}

// /accept og /reject rammer forbi af to vidt forskellige grunde: enten venter
// der intet resultat i kanalen, eller også er det en kamp man ikke selv er med
// i. "Du skal være med i kampen" er direkte vildledende i det første tilfælde,
// så det ene ekstra opslag på fejlstien er det værd.
async function explainMissingResult(db, channelId, verb) {
    const waiting = await db.collection(GAMES_COLLECTION).countDocuments({ status: "result", channelId });
    if (waiting === 0) {
        return "There is no reported result waiting right now. " +
            "Report one with **/result** — and if you just did, it has already been settled.";
    }
    return `You have to be part of the game to *${verb}* it!`;
}

// --- Autocomplete ---

// Lidt under Discords 3 sekunder, så der er tid til at svare med en tom liste.
const AUTOCOMPLETE_BUDGET_MS = 2500;
// Discord afviser hele svaret hvis ét forslag er længere end 100 tegn.
const CHOICE_NAME_MAX = 100;

async function autocompleteWithin(interaction, env, budgetMs) {
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), budgetMs); });
    const choices = await Promise.race([
        autocomplete(interaction, env).catch(err => {
            console.error(`Autocomplete fejlede (${interaction.data.name}):`, err);
            return [];
        }),
        timeout
    ]);
    clearTimeout(timer);
    if (choices === null) console.error(`Autocomplete nåede ikke frem inden ${budgetMs} ms (${interaction.data.name})`);
    return choices ?? [];
}

async function autocomplete(interaction, env) {
    const { name, options = [] } = interaction.data;
    const focused = options.find(o => o.focused);
    if (!focused) return [];
    const channelId = interaction.channel_id;
    const userId = interaction.member?.user?.id;

    const client = new MongoClient(env.MONGODB_URI, {
        serverSelectionTimeoutMS: AUTOCOMPLETE_BUDGET_MS, connectTimeoutMS: AUTOCOMPLETE_BUDGET_MS
    });
    try {
        await client.connect();
        const db = client.db(DB_ELO_NAME);

        if (name === "bet") {
            // Samme udvalg og rækkefølge som /bet selv, ellers peger match:2 på en
            // anden kamp i forslaget end i kommandoen.
            const games = await db.collection(GAMES_COLLECTION).find(
                { status: "started", channelId }
            ).sort({ _id: 1 }).toArray();
            const names = await fetchTeamNames(db, channelId,
                games.flatMap(g => [gamePairKey(g, 1), gamePairKey(g, 2)]));
            if (focused.name === "match") return betMatchChoices(games, names, String(focused.value ?? ""));
            if (focused.name === "team") {
                // Under autocomplete kommer de andre felter som det man har tastet,
                // evt. en tom streng.
                const match = String(options.find(o => o.name === "match")?.value ?? "").trim();
                return betTeamChoices(games, names, /^\d+$/.test(match) ? Number(match) : undefined);
            }
            return [];
        }

        if (name === "result") {
            const team = focused.name === "team_1_score" ? 1 : focused.name === "team_2_score" ? 2 : null;
            if (!team) return [];
            const game = await db.collection(GAMES_COLLECTION).findOne({
                status: "started", channelId,
                $or: [{ playerId1: userId }, { playerId2: userId }, { playerId3: userId }, { playerId4: userId }]
            });
            const names = game ? await getGameTeamNames(db, channelId, game) : null;
            return resultScoreChoices(game, team, names, String(focused.value ?? ""));
        }
        return [];
    } finally {
        await client.close();
    }
}

function choice(name, value) {
    const short = name.length > CHOICE_NAME_MAX ? name.slice(0, CHOICE_NAME_MAX - 1) + "…" : name;
    return { name: short, value };
}

// "Team 1 — Nordic Chaos (Anna & Bo)" — nummeret først, for det er det der
// bliver stående i kommandoen.
function teamChoiceName(game, team, teamNames) {
    return `${teamHeading(team, teamNames?.[team])} (${getTeamLabel(game, team)})`;
}

// names er en Map fra makkerpar til holdnavn, som fetchTeamNames giver den.
export function betTeamChoices(games, names, matchNumber) {
    let game = null;
    if (matchNumber !== undefined) game = games[matchNumber - 1] ?? null;
    else if (games.length === 1) game = games[0];

    if (!game) {
        const hint = games.length === 0 ? "no match is running"
            : matchNumber !== undefined ? `there is no match ${matchNumber}`
            : "fill in match to see the players";
        return [1, 2].map(t => choice(`Team ${t} (${hint})`, t));
    }
    const teamNames = teamNamesFrom(names, game);
    return [1, 2].map(t => choice(teamChoiceName(game, t, teamNames), t));
}

export function betMatchChoices(games, names, typed) {
    return games
        .map((g, i) => {
            const n = teamNamesFrom(names, g);
            return choice(`${i + 1}: ${getTeamLabel(g, 1, n)} vs ${getTeamLabel(g, 2, n)}`, i + 1);
        })
        .filter(c => String(c.value).startsWith(typed.trim()))
        .slice(0, 25);
}

// Ét forslag: holdet med det tastede tal, eller 0 før man har tastet noget.
// Discord har ingen overskrift i listen, så holdet står på selve forslaget.
export function resultScoreChoices(game, team, teamNames, typed) {
    const text = typed.trim();
    let score;
    if (text === "") score = 0;
    else if (/^-?\d+$/.test(text) && Number.isSafeInteger(Number(text))) score = Number(text);
    else return [];

    const label = game ? teamChoiceName(game, team, teamNames) : `Team ${team}`;
    return [choice(`${label}: ${score}`, score)];
}

// --- Væddemål ---

// teamNames er valgfrit: uden holdnavne står der bare spillerne, som før.
function getTeamLabel(game, team, teamNames) {
    if (game.type === "single") return team === 1 ? game.playerName1 : game.playerName2;
    const players = team === 1
        ? `${game.playerName1} & ${game.playerName2}`
        : `${game.playerName3} & ${game.playerName4}`;
    return teamNames?.[team] ? `${teamNames[team]} (${players})` : players;
}

// teamScore afgør retningen, ikke fortegnet på teamEloDiff. En stor favorit der
// vinder kan nemlig ende på 0 point efter afrunding, og så skal tilskueren
// stadig have sit minimum ud af det.
function calculateBetPayout(teamScore, teamEloDiff) {
    if (teamScore === 1) return Math.max(BET_MINIMUM, Math.round(teamEloDiff * BET_SHARE));
    if (teamScore === 0) return -Math.max(BET_MINIMUM, Math.round(Math.abs(teamEloDiff) * BET_SHARE));
    return 0; // uafgjort: væddemålet er dødt
}

async function settleBets(db, game, team1Diff, team2Diff, channelId, isBlind, teamNames) {
    const none = { summary: "", payouts: [] };
    const bets = game.bets || [];
    if (bets.length === 0) return none;

    // To spillere kan nå at skrive /accept samtidig. Den første der sætter
    // betsSettled vinder, så ingen får udbetalt to gange.
    const claim = await db.collection(GAMES_COLLECTION).updateOne(
        { _id: game._id, betsSettled: { $ne: true } },
        { $set: { betsSettled: true } }
    );
    if (claim.matchedCount === 0) return none;

    // Et væddemål flytter kun ratingen — ikke wins, loses eller streaks.
    const ratingField = game.type === "single" ? "singleRanking" : "doubleRanking";

    const lines = [];
    const payouts = [];

    for (const bet of bets) {
        const teamScore = bet.team === 1 ? game.team1Score : game.team2Score;
        const teamEloDiff = bet.team === 1 ? team1Diff : team2Diff;
        const payout = calculateBetPayout(teamScore, teamEloDiff);

        if (payout === 0) {
            lines.push(`${bet.playerName} bet on ${teamHeading(bet.team, teamNames?.[bet.team])}: draw, nothing won or lost.`);
            continue;
        }

        // $inc frem for læs-og-skriv, så to samtidige opdateringer ikke kan
        // overskrive hinandens resultat.
        const updated = await db.collection(PLAYERS_COLLECTION).findOneAndUpdate(
            { playerId: bet.playerId, channelId: channelId },
            { $inc: { [ratingField]: payout } },
            { returnDocument: 'after' }
        );
        if (!updated) continue; // spilleren er væk, fx efter /reset-season

        payouts.push({ playerId: bet.playerId, playerName: bet.playerName, team: bet.team, payout });
        lines.push(`${bet.playerName} bet on ${teamHeading(bet.team, teamNames?.[bet.team])}: ${payout > 0 ? "+" : ""}${payout} elo -> ${updated[ratingField]}`);
    }

    if (lines.length === 0) return { summary: "", payouts };
    if (isBlind) return { summary: `**BETS**\n🙈 ${payouts.length} bet(s) were settled in the shadows.`, payouts };
    return { summary: `**BETS**\n${lines.join('\n')}`, payouts };
}

// --- RNGdle ---

function getCopenhagenParts(date) {
    const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Europe/Copenhagen', hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    const map = {};
    for (const p of fmt.formatToParts(date)) map[p.type] = p.value;
    return {
        hour: Number(map.hour), minute: Number(map.minute), second: Number(map.second),
        // Spildøgnet følger København, ikke UTC. dateKey er nøglen til "ét rul pr.
        // spiller pr. dag" og til at finde dagens rul igen ved annonceringen.
        dateKey: `${map.year}-${map.month}-${map.day}`
    };
}

// Bandlyste spillere står som kommasepareret liste af Discord-bruger-ID'er i
// wrangler.toml. Tom streng = ingen bandlyste.
function getBannedRngdleIds(env) {
    return new Set((env.RNGDLE_BANNED_IDS ?? "").split(',').map(s => s.trim()).filter(Boolean));
}

// Discord-tilladelser er ét bitfelt sendt som streng. Vi nægter både SEND_MESSAGES
// og SEND_MESSAGES_IN_THREADS, så en bandlyst ikke bare kan poste i en tråd i stedet.
const RNGDLE_DENY_WRITE_BITS = ((1n << 11n) | (1n << 38n)).toString();

// Kører på hvert cron-tick — ikke kun kl. 16 — så en nyudrullet bandlysning slår
// igennem så hurtigt som muligt. PUT overskriver hele brugerens overwrite, så det
// er idempotent og harmløst at sætte den samme igen hver gang.
async function enforceRngdleBans(env) {
    if (!env.DISCORD_BOT_TOKEN || !env.RNGDLE_CHANNEL_ID) return;

    for (const userId of getBannedRngdleIds(env)) {
        const res = await fetch(
            `https://discord.com/api/v10/channels/${env.RNGDLE_CHANNEL_ID}/permissions/${userId}`,
            {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}`,
                    "X-Audit-Log-Reason": "Banned from RNGdle"
                },
                // type 1 = overwrite på et medlem (0 ville være en rolle).
                body: JSON.stringify({ type: 1, allow: "0", deny: RNGDLE_DENY_WRITE_BITS })
            }
        );
        // Typisk fordi bottens rolle mangler Manage Roles eller ligger under
        // brugerens højeste rolle. Log og fortsæt — resten af bandlysningen
        // (resultater og stilling) skal virke uanset.
        if (!res.ok) console.log(`RNGdle ban: could not block ${userId} from writing (${res.status})`);
    }
}

// Ét rul pr. spiller pr. dag. Dokumentnøglen er (channelId, playerId, dateKey), og
// et unikt indeks på den kombination er det, der faktisk håndhæver reglen — to
// samtidige /roll kan ikke begge slippe igennem. Indekset sikres én gang pr.
// isolate; kaldet er idempotent og koster kun noget ved kold start.
let rollIndexEnsured = null;
function ensureRollIndex(db) {
    if (!rollIndexEnsured) {
        rollIndexEnsured = db.collection(RNGDLE_ROLLS_COLLECTION)
            .createIndex({ channelId: 1, playerId: 1, dateKey: 1 }, { unique: true })
            // Slår det fejl, prøver næste kald igen frem for at cache fejlen.
            .catch(err => { rollIndexEnsured = null; throw err; });
    }
    return rollIndexEnsured;
}

// Kryptografisk tilfældigt tal i 0..1.000.000 uden modulo-skævhed: vi trækker om,
// hvis lodtrækningen lander i det sidste, ufuldstændige interval.
function randomRoll() {
    const span = MAX_ROLL + 1;
    const limit = Math.floor(0xFFFFFFFF / span) * span;
    const buf = new Uint32Array(1);
    let v;
    do { crypto.getRandomValues(buf); v = buf[0]; } while (v >= limit);
    return v % span;
}

// Højeste og laveste EP der er set i kanalen før nu — både for alle og for
// spilleren selv. Begge dele hentes i ét gennemløb: $cond nulstiller de andres rul,
// og $min/$max springer null over, så personlige felter kommer tilbage som null
// præcis når spilleren ikke har rullet før. Bandlyste holdes ude, ligesom i
// stillingen, så en snyders gamle rul ikke kan sidde på rekorden.
async function getRngdleRecords(db, channelId, playerId, bannedIds) {
    const match = { channelId };
    if (bannedIds?.size) match.playerId = { $nin: [...bannedIds] };

    const mine = field => ({ $cond: [{ $eq: ["$playerId", playerId] }, field, null] });
    const [rec] = await db.collection(RNGDLE_ROLLS_COLLECTION).aggregate([
        { $match: match },
        {
            $group: {
                _id: null,
                globalMax: { $max: "$ep" }, globalMin: { $min: "$ep" },
                personalMax: { $max: mine("$ep") }, personalMin: { $min: mine("$ep") }
            }
        }
    ]).toArray();

    return rec ?? null;
}

// Afgør hvilken rekord et rul på `ep` sætter, hvis nogen. Der skal slås strengt —
// en tangering er ikke en rekord — og en global rekord fortrænger den personlige,
// for den indebærer den allerede. Uden tidligere rul er der ingen rekord: det
// allerførste rul i kanalen er trivielt både højeste og laveste.
function recordFor(ep, rec) {
    if (!rec) return null;
    if (ep > rec.globalMax) return { scope: 'global', kind: 'high' };
    if (ep < rec.globalMin) return { scope: 'global', kind: 'low' };
    if (rec.personalMax === null) return null;
    if (ep > rec.personalMax) return { scope: 'personal', kind: 'high' };
    if (ep < rec.personalMin) return { scope: 'personal', kind: 'low' };
    return null;
}

// Ruller dagens tal. Returnerer { roll, scored, alreadyRolled, record } — har
// spilleren allerede rullet i dag, får vi det gamle rul tilbage i stedet for et nyt.
// Rekorderne slås op FØR indsættelsen, så øjebliksbilledet er alt der lå før dette
// rul, uden at vi skal filtrere det nye dokument fra bagefter.
async function rollForToday(db, channelId, playerId, name, dateKey, bannedIds) {
    await ensureRollIndex(db);
    const col = db.collection(RNGDLE_ROLLS_COLLECTION);

    const number = randomRoll();
    const scored = computeRoll(number);
    const doc = {
        channelId, playerId, dateKey, name,
        number, ep: scored.totalEP, tier: scored.tier,
        rolledAt: new Date()
    };

    const before = await getRngdleRecords(db, channelId, playerId, bannedIds);

    try {
        await col.insertOne(doc);
        return { roll: doc, scored, alreadyRolled: false, record: recordFor(scored.totalEP, before) };
    } catch (err) {
        // 11000 = unique index violation, dvs. spilleren har rullet i dag.
        if (err.code !== 11000) throw err;
        // Øjebliksbilledet indeholder spillerens eget rul fra i dag og siger derfor
        // ingenting — og gensynet med dagens rul viser alligevel ingen rekord.
        const existing = await col.findOne({ channelId, playerId, dateKey });
        return { roll: existing, scored: computeRoll(existing.number), alreadyRolled: true, record: null };
    }
}

// Samme øjebliksbillede som getRngdleRecords, bare for alle spillere på én gang og
// kun af rullene fra FØR en given dag. Dagsannonceringen skal afgøre rekorder for
// hele dagens felt, og ét gennemløb er billigere end ét opslag pr. deltager.
// Returnerer null, hvis ingen har rullet før dagen — så findes der ingen rekorder.
async function getRngdleRecordsBefore(db, channelId, bannedIds, dateKey) {
    const match = { channelId, dateKey: { $lt: dateKey } };
    if (bannedIds?.size) match.playerId = { $nin: [...bannedIds] };

    const [rec] = await db.collection(RNGDLE_ROLLS_COLLECTION).aggregate([
        { $match: match },
        { $group: { _id: "$playerId", max: { $max: "$ep" }, min: { $min: "$ep" } } },
        {
            $group: {
                _id: null,
                globalMax: { $max: "$max" }, globalMin: { $min: "$min" },
                personal: { $push: { playerId: "$_id", max: "$max", min: "$min" } }
            }
        }
    ]).toArray();
    if (!rec) return null;

    return {
        globalMax: rec.globalMax, globalMin: rec.globalMin,
        personal: new Map(rec.personal.map(p => [p.playerId, p]))
    };
}

// Finder de rekorder dagens rul satte, i den rækkefølge de blev rullet. Regnes
// præcis som ved selve rullet: hvert rul måles mod alt der lå før det, så den
// globale rekord løber med gennem dagen — slår to spillere den gamle rekord, er
// det kun den der ligger højest der får den, medmindre de begge slog den forrige.
// Spilleren selv har højst ét rul om dagen, så den personlige del står fast.
export function recordsForDay(todays, before) {
    if (!before) return [];
    let { globalMax, globalMin } = before;
    const records = [];
    for (const roll of [...todays].sort((a, b) => a.rolledAt - b.rolledAt)) {
        const own = before.personal.get(roll.playerId);
        const record = recordFor(roll.ep, {
            globalMax, globalMin,
            personalMax: own?.max ?? null, personalMin: own?.min ?? null
        });
        if (record) records.push({ roll, record });
        globalMax = Math.max(globalMax, roll.ep);
        globalMin = Math.min(globalMin, roll.ep);
    }
    return records;
}

// En Discord-besked kan højst være 2000 tegn, så både badge-listen, stillingen og
// dagens rekorder skæres af frem for at risikere at hele beskeden bliver afvist.
// Rekordloftet er lavt, fordi rekorderne deler besked med podiet og stillingen. Lofterne alene garanterer ikke noget, da sektionerne ikke kender
// hinandens størrelse — dagsannonceringen måles derfor til sidst som helhed i
// fitRngdleAnnouncement.
const DISCORD_MESSAGE_LIMIT = 2000;
const RNGDLE_BADGE_LIMIT = 12;
const RNGDLE_LEADERBOARD_LIMIT = 15;
const RNGDLE_DAILY_RECORD_LIMIT = 5;

// Discord tæller tegn som kodepunkter, så en emoji er ét tegn og ikke to.
function messageLength(content) {
    return [...content].length;
}

// Én percentilside pænt formateret. Vi viser kun få decimaler, så "0,003 %" ikke
// drukner i støj: store tal rundes til hele, ellers holder vi to betydende cifre.
// Klampes til [0,1; 100], så vi hverken lover "0 %" (umuligt — rullet tæller sig selv
// med) eller mere end 100 %.
function formatPercentSide(percent) {
    const p = Math.min(100, Math.max(0.1, percent));
    return p >= 10 ? Math.round(p).toString() : p.toFixed(p >= 1 ? 1 : 2);
}

// Vis den side rullet hører til: er det i den bedre halvdel, er "top X %" mest
// sigende; ligger det i bunden, læser "bund Y %" langt bedre end "top 88 %".
function formatPercentile(percentile) {
    return percentile.topPercent <= percentile.bottomPercent
        ? `📊 Top ${formatPercentSide(percentile.topPercent)}% of all rolls`
        : `📊 Bottom ${formatPercentSide(percentile.bottomPercent)}% of all rolls`;
}

// Samme valg af side som formatPercentile, bare uden pynt: i historikken står
// percentilen sidst på en linje der i forvejen rummer dato, tal, tier og EP, og
// "📊 Top 3% of all rolls" pr. linje ville sprænge beskeden.
export function formatPercentileShort(percentile) {
    if (!percentile) return null;
    return percentile.topPercent <= percentile.bottomPercent
        ? `top ${formatPercentSide(percentile.topPercent)}%`
        : `bottom ${formatPercentSide(percentile.bottomPercent)}%`;
}

function formatRoll(scored, percentile) {
    const lines = [
        `🎲 **${scored.number}**`,
        `${tierEmoji(scored.tier)} **${scored.tier.toUpperCase()}** — **${scored.totalEP.toLocaleString()} EP**`
    ];
    if (percentile) lines.push(formatPercentile(percentile));
    return lines.join('\n\n');
}

// Rekordlinjen der hænges på det offentlige rul. Kun én linje ad gangen — recordFor
// har allerede afgjort hvilken der er den stærkeste.
const RNGDLE_RECORD_LINES = {
    'global:high': "👑 **NEW ALL-TIME HIGH** — nobody here has ever rolled better!",
    'global:low': "💀 **NEW ALL-TIME LOW** — the worst roll this channel has ever seen.",
    'personal:high': "🎉 **New personal record** — your best roll ever!",
    'personal:low': "📉 **New personal low** — you have never done worse.",
};

function formatRecord(record) {
    return record ? RNGDLE_RECORD_LINES[`${record.scope}:${record.kind}`] : null;
}

// Rekorderne i dagsannonceringen omtaler spilleren i tredje person; sætningen
// færdiggøres med mention foran.
const RNGDLE_RECORD_ANNOUNCEMENTS = {
    'global:high': "👑 set a **NEW ALL-TIME HIGH** — nobody here has ever rolled better!",
    'global:low': "💀 set a **NEW ALL-TIME LOW** — the worst roll this channel has ever seen.",
    'personal:high': "🎉 set a **new personal record** — their best roll ever!",
    'personal:low': "📉 hit a **new personal low** — they have never done worse.",
};

const RNGDLE_DAILY_TOP = 3;

// Dagens resultat: podiet med percentil pr. rul, og de rekorder dagen satte.
// Rullene mentiones med id, så de pinger — i modsætning til stillingen, der
// viser navne. percentileAt er opslaget fra makePercentileLookup.
export function formatRngdleDayResult(todays, percentileAt, records) {
    const top = [...todays]
        .sort((a, b) => b.ep - a.ep || a.rolledAt - b.rolledAt)
        .slice(0, RNGDLE_DAILY_TOP);

    const sections = [
        `🏆 **Top rolls today**\n` + top.map((r, i) => {
            const percentile = formatPercentileShort(percentileAt(r.ep));
            return `${rankPrefix(i)} <@${r.playerId}> — 🎲 **${r.number}** ${tierEmoji(r.tier)} **${r.ep.toLocaleString()} EP**` +
                (percentile ? ` (${percentile} of all rolls)` : '');
        }).join('\n')
    ];

    if (records.length) {
        // Globale rekorder er de interessante, så de skal med før de personlige
        // når der skæres. Den stabile sortering holder rullerækkefølgen inden for
        // hver gruppe.
        const ordered = [...records].sort((a, b) =>
            (a.record.scope === 'global' ? 0 : 1) - (b.record.scope === 'global' ? 0 : 1));
        const shown = ordered.slice(0, RNGDLE_DAILY_RECORD_LIMIT);
        const lines = shown.map(({ roll, record }) =>
            `<@${roll.playerId}> ${RNGDLE_RECORD_ANNOUNCEMENTS[`${record.scope}:${record.kind}`]}`);
        if (ordered.length > shown.length) lines.push(`…and ${ordered.length - shown.length} more records`);
        sections.push(lines.join('\n'));
    }
    return sections;
}

// Kun badges der rent faktisk giver point vises — de fortrængte ville bare støje
// med "0 EP"-linjer, og der kan sagtens være 20 af dem på ét rul. Bruges kun i det
// ephemerale svar på "Show badges", så den offentlige besked ikke spammes.
function formatBadgeBreakdown(scored) {
    const scoring = scored.badges.filter(b => b.ep > 0);
    const shown = scoring.slice(0, RNGDLE_BADGE_LIMIT);
    const lines = shown.map(b => `${b.emoji} ${b.label} — ${b.ep.toLocaleString()} EP`);
    if (scoring.length > shown.length) lines.push(`…and ${scoring.length - shown.length} more`);
    return lines.join('\n');
}

// Knaprække til at hente badge-listen ephemeral. Tallet i custom_id er nok til at
// genberegne alt — computeRoll er en ren funktion, så der er ingen state at slå op.
function rngdleBadgesRow(number) {
    return [{
        type: 1,
        components: [{ type: 2, style: 2, label: "Show badges", custom_id: `rngdle_badges:${number}` }]
    }];
}

// Den samlede stilling: summér EP pr. spiller på tværs af alle dage. Rullene er
// kilden til sandheden, så stillingen kan altid regnes forfra og kan ikke komme
// ud af trit med dem — også dagssejrene, som ellers skulle vedligeholdes separat.
async function getRngdleStandings(db, channelId, bannedIds) {
    const match = { channelId };
    if (bannedIds?.size) match.playerId = { $nin: [...bannedIds] };

    return db.collection(RNGDLE_ROLLS_COLLECTION).aggregate([
        { $match: match },
        // Først samles dagene, så hver dag kender sit eget bedste rul. Deler to
        // spillere dagens bedste, får de begge en sejr.
        {
            $group: {
                _id: "$dateKey",
                maxEp: { $max: "$ep" },
                rolls: { $push: { playerId: "$playerId", ep: "$ep", name: "$name", rolledAt: "$rolledAt" } }
            }
        },
        { $unwind: "$rolls" },
        // Navne kan skifte, og vi vil vise det nyeste. $last tager sidste dokument
        // i den rækkefølge de kommer ind i grupperingen, så sorteringen på rolledAt
        // er det, der gør "sidste" til "nyeste" — uden den er navnet vilkårligt.
        { $sort: { "rolls.rolledAt": 1 } },
        {
            $group: {
                _id: "$rolls.playerId",
                totalEp: { $sum: "$rolls.ep" },
                days: { $sum: 1 },
                best: { $max: "$rolls.ep" },
                wins: { $sum: { $cond: [{ $eq: ["$rolls.ep", "$maxEp"] }, 1, 0] } },
                name: { $last: "$rolls.name" }
            }
        },
        { $sort: { totalEp: -1, wins: -1 } }
    ]).toArray();
}

// De dårligste enkeltrul nogensinde. Her rangeres RULLENE, ikke spillerne — samme
// spiller kan sagtens ligge på flere pladser, det er hele pointen med en hall of
// shame. Bemærk at lave TAL ikke hører hjemme her: 0, 7 og 69 scorer skyhøjt.
// Ældste rul først ved lige EP, så listen ikke hopper rundt mellem to kald.
async function getRngdleLowestRolls(db, channelId, bannedIds) {
    const match = { channelId };
    if (bannedIds?.size) match.playerId = { $nin: [...bannedIds] };

    return db.collection(RNGDLE_ROLLS_COLLECTION)
        .find(match)
        .sort({ ep: 1, rolledAt: 1 })
        .limit(RNGDLE_LEADERBOARD_LIMIT)
        .toArray();
}

// Hvor godt ligger ét rul mod alle rul nogensinde i kanalen? Vi tæller både hvor
// mange rul der er mindst lige så høje (top) og mindst lige så lave (bund) og deler
// med totalen. Begge sider regnes ærligt hver for sig, så vi kan vise den side rullet
// hører til: et topscore-rul bliver "top 0,x %", et 0 EP-rul "bund 0,x %".
// Bandlyste tælles ikke med, helt som i de øvrige opgørelser. Kald EFTER at rullet
// er gemt, så det tæller sig selv med (og totalen aldrig er 0).
async function getRollPercentile(db, channelId, ep, bannedIds) {
    const match = { channelId };
    if (bannedIds?.size) match.playerId = { $nin: [...bannedIds] };

    const col = db.collection(RNGDLE_ROLLS_COLLECTION);
    const [total, atOrAbove, atOrBelow] = await Promise.all([
        col.countDocuments(match),
        col.countDocuments({ ...match, ep: { $gte: ep } }),
        col.countDocuments({ ...match, ep: { $lte: ep } })
    ]);
    if (!total) return null;
    return {
        topPercent: (atOrAbove / total) * 100,
        bottomPercent: (atOrBelow / total) * 100,
        total
    };
}

// Hele kanalens EP-fordeling som (ep, antal) sorteret stigende. Historikken skal
// percentilere hvert eneste rul på listen, og getRollPercentile koster tre
// tællinger pr. opslag — 15 linjer ville blive til 45 databasekald. Fordelingen
// er ét kald, og percentilerne regnes derefter lokalt. Bandlyste holdes ude,
// præcis som i getRollPercentile, så de to tal siger det samme.
async function getRngdleEpDistribution(db, channelId, bannedIds) {
    const match = { channelId };
    if (bannedIds?.size) match.playerId = { $nin: [...bannedIds] };

    return db.collection(RNGDLE_ROLLS_COLLECTION).aggregate([
        { $match: match },
        { $group: { _id: "$ep", count: { $sum: 1 } } },
        { $sort: { _id: 1 } }
    ]).toArray();
}

// Laver et percentilopslag ud af fordelingen. Returnerer den samme form som
// getRollPercentile — begge sider tælles ærligt hver for sig, og et rul tæller
// sig selv med — så formateringen kan bruges uændret på begge.
export function makePercentileLookup(distribution) {
    const eps = distribution.map(d => d._id);
    // cumulative[i] = antal rul med ep <= eps[i].
    const cumulative = [];
    let running = 0;
    for (const d of distribution) cumulative.push(running += d.count);
    const total = running;

    if (!total) return () => null;

    return ep => {
        // Første indeks hvor eps[i] >= ep. Fordelingen er sorteret, så en
        // binærsøgning holder opslaget billigt uanset hvor mange rul kanalen har.
        let lo = 0, hi = eps.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (eps[mid] < ep) lo = mid + 1; else hi = mid;
        }
        const below = lo > 0 ? cumulative[lo - 1] : 0;
        const atOrBelow = eps[lo] === ep ? cumulative[lo] : below;
        return {
            topPercent: ((total - below) / total) * 100,
            bottomPercent: (atOrBelow / total) * 100,
            total
        };
    };
}

// De bedste enkeltrul nogensinde — samme princip som ovenfor, bare vendt om.
// Her rangeres RULLENE, ikke spillerne, og listen er sorteret på EP, ikke tal.
async function getRngdleHighestRolls(db, channelId, bannedIds) {
    const match = { channelId };
    if (bannedIds?.size) match.playerId = { $nin: [...bannedIds] };

    return db.collection(RNGDLE_ROLLS_COLLECTION)
        .find(match)
        .sort({ ep: -1, rolledAt: 1 })
        .limit(RNGDLE_LEADERBOARD_LIMIT)
        .toArray();
}

// Dagens felt, bedste rul først. Dagen er ikke afgjort før annonceringen kl. 16,
// så det her er en mellemstilling — derfor ingen medaljer, kun rækkefølgen.
async function getRngdleDailyRolls(db, channelId, bannedIds, dateKey) {
    const match = { channelId, dateKey };
    if (bannedIds?.size) match.playerId = { $nin: [...bannedIds] };

    return db.collection(RNGDLE_ROLLS_COLLECTION)
        .find(match)
        .sort({ ep: -1, rolledAt: 1 })
        .toArray();
}

// Alle stats for én spiller. Rullene er kilden til sandheden, så alt regnes forfra
// derfra og kan ikke komme ud af trit. Bandlyste behandles som havde de ikke rullet
// — helt som i stillingen, hvor de filtreres væk. Returnerer null, hvis spilleren
// ikke har rullet (eller er bandlyst), så kaldstedet kan vise en pæn besked.
async function getRngdlePlayerStats(db, channelId, playerId, bannedIds) {
    if (bannedIds?.has(playerId)) return null;
    const col = db.collection(RNGDLE_ROLLS_COLLECTION);

    const rolls = await col.find({ channelId, playerId }).sort({ rolledAt: 1 }).toArray();
    if (!rolls.length) return null;

    // Dagssejre kræver dagens bedste rul på tværs af ALLE (ikke-bandlyste) spillere,
    // ikke bare denne ene — derfor et separat opslag. Deler man dagen, vinder begge,
    // præcis som i den samlede stilling.
    const dayMatch = { channelId };
    if (bannedIds?.size) dayMatch.playerId = { $nin: [...bannedIds] };
    const dayMaxima = await col.aggregate([
        { $match: dayMatch },
        { $group: { _id: "$dateKey", maxEp: { $max: "$ep" } } }
    ]).toArray();
    const maxByDay = new Map(dayMaxima.map(d => [d._id, d.maxEp]));

    let totalEp = 0, best = rolls[0], worst = rolls[0], wins = 0;
    // Den dyreste ENKELTE badge spilleren nogensinde har optjent. Badges gemmes ikke
    // på rullene, men computeRoll er en ren funktion, så de kan genberegnes fra tallet.
    let biggestBadge = null, biggestBadgeNumber = null;
    for (const r of rolls) {
        totalEp += r.ep;
        if (r.ep > best.ep) best = r;
        if (r.ep < worst.ep) worst = r;
        if (r.ep === maxByDay.get(r.dateKey)) wins++;
        for (const b of computeRoll(r.number).badges) {
            if (b.ep > 0 && (!biggestBadge || b.ep > biggestBadge.ep)) {
                biggestBadge = b;
                biggestBadgeNumber = r.number;
            }
        }
    }

    return {
        name: rolls[rolls.length - 1].name,
        rolls: rolls.length,
        totalEp, wins, best, worst,
        biggestBadge, biggestBadgeNumber
    };
}

// En spillers rul i omvendt kronologisk orden, hvert med sin percentil mod alle
// rul i kanalen. Nyeste først, for det er dem man spørger til — de ældste er
// allerede afgjort, og de bedste og værste står i /roll-stats. Percentilen
// regnes ud fra fordelingen, så hele historikken koster to opslag i alt.
// Bandlyste behandles som havde de ikke rullet, helt som i /roll-stats.
async function getRngdlePlayerHistory(db, channelId, playerId, bannedIds) {
    if (bannedIds?.has(playerId)) return null;
    const col = db.collection(RNGDLE_ROLLS_COLLECTION);

    // Ét rul pr. dag pr. spiller, så listen er højst så lang som antallet af dage
    // der er spillet — den kan trygt hentes hel og skæres af i formateringen.
    const [rolls, distribution] = await Promise.all([
        col.find({ channelId, playerId }).sort({ rolledAt: -1 }).toArray(),
        getRngdleEpDistribution(db, channelId, bannedIds)
    ]);
    if (!rolls.length) return null;

    const percentileOf = makePercentileLookup(distribution);
    return {
        name: rolls[0].name,
        totalEp: rolls.reduce((sum, r) => sum + r.ep, 0),
        rolls: rolls.map(r => ({ ...r, percentile: percentileOf(r.ep) }))
    };
}

// Fælles ramme om de tre stillinger: overskrift, streg og loftet på antal linjer.
function formatRngdleBoard(title, entries, line, limit = RNGDLE_LEADERBOARD_LIMIT) {
    if (!entries.length) return null;

    const shown = entries.slice(0, limit);
    const lines = shown.map(line);
    if (entries.length > shown.length) lines.push(`…and ${entries.length - shown.length} more`);

    return `${title}\n` +
        "--------------------------------------\n" +
        lines.join('\n');
}

function rankPrefix(i) {
    return i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}. `;
}

function formatRngdleLeaderboard(standings, limit = RNGDLE_LEADERBOARD_LIMIT) {
    return formatRngdleBoard("🏅 **All-time RNGdle leaderboard** 🏅", standings, (t, i) => {
        const days = `${t.days} ${t.days === 1 ? 'day' : 'days'}`;
        const wins = `${t.wins} ${t.wins === 1 ? 'win' : 'wins'}`;
        return `${rankPrefix(i)}${t.name} — **${t.totalEp.toLocaleString()} EP** (${days}, ${wins}, best ${t.best.toLocaleString()})`;
    }, limit);
}

// Samler dagsannonceringen så den med sikkerhed holder sig under Discords grænse.
// Stillingen er det der fylder, og bunden af den er det mindst interessante, så
// den skæres først: én række ad gangen nedefra. Rækker det ikke, falder
// sektionerne bagfra, så podiet er det sidste der står tilbage. Halelinjen
// fortæller hvor mange rækker der blev skåret.
export function fitRngdleAnnouncement(sections, standings, limit = DISCORD_MESSAGE_LIMIT) {
    const fits = content => messageLength(content) <= limit;

    for (let rows = Math.min(RNGDLE_LEADERBOARD_LIMIT, standings.length); rows >= 1; rows--) {
        const content = [...sections, formatRngdleLeaderboard(standings, rows)].join('\n\n');
        if (fits(content)) return content;
    }
    for (let kept = sections.length; kept >= 1; kept--) {
        const content = sections.slice(0, kept).join('\n\n');
        if (fits(content)) return content;
    }
    return sections[0];
}

// Forespørgslen henter allerede kun RNGDLE_LEADERBOARD_LIMIT rul, så der er aldrig
// et "…and N more" at vise her — listen ER de værste, ikke en afkortning af dem.
function formatRngdleLowest(rolls) {
    return formatRngdleBoard("🗑️ **All-time lowest rolls** 🗑️", rolls, (r, i) =>
        `${i + 1}. ${r.name} — 🎲 **${r.number}** ${tierEmoji(r.tier)} **${r.ep.toLocaleString()} EP** (${r.dateKey})`
    );
}

function formatRngdleHighest(rolls) {
    return formatRngdleBoard("👑 **All-time highest rolls** 👑", rolls, (r, i) =>
        `${i + 1}. ${r.name} — 🎲 **${r.number}** ${tierEmoji(r.tier)} **${r.ep.toLocaleString()} EP** (${r.dateKey})`
    );
}

function formatRngdleDaily(rolls, dateKey) {
    return formatRngdleBoard(`📅 **RNGdle today — ${dateKey}** 📅`, rolls, (r, i) =>
        `${i + 1}. ${r.name} — 🎲 **${r.number}** ${tierEmoji(r.tier)} **${r.ep.toLocaleString()} EP**`
    );
}

function formatRngdlePlayerStats(s) {
    const wins = `${s.wins} ${s.wins === 1 ? 'win' : 'wins'}`;
    const rolls = `${s.rolls} ${s.rolls === 1 ? 'roll' : 'rolls'}`;
    const lines = [
        `📊 **RNGdle stats — ${s.name}** 📊`,
        "--------------------------------------",
        `🎲 Rolls: **${rolls}**   🏆 Daily wins: **${wins}**`,
        `💰 Total EP: **${s.totalEp.toLocaleString()}**`,
        formatStatRoll("📈 Best roll", s.best),
        formatStatRoll("📉 Lowest roll", s.worst),
    ];
    if (s.biggestBadge) {
        lines.push(
            `🏅 Biggest badge: ${s.biggestBadge.emoji} **${s.biggestBadge.label}** ` +
            `— **${s.biggestBadge.ep.toLocaleString()} EP** (from 🎲 ${s.biggestBadgeNumber})`
        );
    }
    return lines.join('\n');
}

const RNGDLE_HISTORY_PAGE_SIZE = 15;

// Historikken deler ramme med stillingerne og vises én side ad gangen — en
// Discord-besked kan højst rumme 2000 tegn. Er siden uden for historikken, vises
// den nærmeste.
export function formatRngdleHistory(h, page = 0) {
    const count = h.rolls.length;
    const pages = Math.ceil(count / RNGDLE_HISTORY_PAGE_SIZE);
    const shown = Math.min(Math.max(page, 0), pages - 1);
    const average = Math.round(h.totalEp / count);
    const summary =
        `🎲 ${count} ${count === 1 ? 'roll' : 'rolls'} · ` +
        `💰 **${h.totalEp.toLocaleString()} EP** · ` +
        `⌀ ${average.toLocaleString()} EP per roll` +
        (pages > 1 ? ` · page ${shown + 1}/${pages}` : '');

    const start = shown * RNGDLE_HISTORY_PAGE_SIZE;
    const rolls = h.rolls.slice(start, start + RNGDLE_HISTORY_PAGE_SIZE);
    return formatRngdleBoard(`📜 **RNGdle history — ${h.name}** 📜\n${summary}`, rolls, r => {
        const percentile = formatPercentileShort(r.percentile);
        return `${r.dateKey} — 🎲 **${r.number}** ${tierEmoji(r.tier)} **${r.ep.toLocaleString()} EP**` +
            (percentile ? ` (${percentile})` : '');
    }, RNGDLE_HISTORY_PAGE_SIZE);
}

// Én side af historikken med knapper til nyere og ældre rul. Spilleren og siden
// sidder i custom_id, så et klik har alt det skal bruge for at slå siden op.
export function rngdleHistoryPage(h, targetId, page) {
    const pages = Math.ceil(h.rolls.length / RNGDLE_HISTORY_PAGE_SIZE);
    const shown = Math.min(Math.max(page, 0), pages - 1);
    const content = formatRngdleHistory(h, shown);
    if (pages <= 1) return { content, components: [] };

    const button = (label, target, disabled) =>
        ({ type: 2, style: 2, label, disabled, custom_id: `rngdle_history:${targetId}:${target}` });
    return {
        content,
        components: [{
            type: 1,
            components: [
                button("◀ Newer", shown - 1, shown === 0),
                button("Older ▶", shown + 1, shown === pages - 1)
            ]
        }]
    };
}

// Klikket er allerede kvitteret, så den nye side leveres ved at redigere den
// besked knapperne sidder på.
async function turnRngdleHistoryPage(interaction, env, targetId, page, colo) {
    const client = await connectMongo(env, { colo });
    let reply;
    try {
        const db = client.db(DB_ELO_NAME);
        const history = await getRngdlePlayerHistory(db, interaction.channel_id, targetId, getBannedRngdleIds(env));
        if (history) {
            const names = await fetchGuildDisplayNames(env, interaction.guild_id);
            reply = rngdleHistoryPage({ ...history, name: currentName(names, targetId, history.name) }, targetId, page);
        } else {
            reply = { content: "That player hasn't rolled yet.", components: [] };
        }
    } finally {
        await client.close();
    }

    const res = await fetch(
        `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`,
        { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(reply) }
    );
    if (!res.ok) console.error(`Discord edit failed (${res.status}): ${await res.text()}`);
}

function formatStatRoll(label, r) {
    return `${label}: 🎲 **${r.number}** ${tierEmoji(r.tier)} **${r.ep.toLocaleString()} EP** (${r.dateKey})`;
}

// Kårer dagens vinder kl. 16 i København. Læser dagens rul fra databasen — der er
// ingen beskeder at fortolke længere, så der er heller ikke noget at snyde med.
async function announceRngdleWinner(env) {
    if (!env.DISCORD_BOT_TOKEN || !env.RNGDLE_CHANNEL_ID) return;

    const parts = getCopenhagenParts(new Date());
    if (parts.hour !== 16) return;

    const banned = getBannedRngdleIds(env);
    const client = await connectMongo(env);
    let sections, standings;
    try {
        const db = client.db(DB_ELO_NAME);

        const match = { channelId: env.RNGDLE_CHANNEL_ID, dateKey: parts.dateKey };
        if (banned.size) match.playerId = { $nin: [...banned] };
        const todays = await db.collection(RNGDLE_ROLLS_COLLECTION).find(match).toArray();
        if (todays.length === 0) return;

        const [distribution, before] = await Promise.all([
            getRngdleEpDistribution(db, env.RNGDLE_CHANNEL_ID, banned),
            getRngdleRecordsBefore(db, env.RNGDLE_CHANNEL_ID, banned, parts.dateKey)
        ]);
        sections = [
            `🎲 **RNGdle Result of the Day** 🎲`,
            ...formatRngdleDayResult(todays, makePercentileLookup(distribution), recordsForDay(todays, before))
        ];

        // Cron'en har ingen interaktion at læse guild-id'et af, så det slås op på
        // kanalen. Mislykkes det, får stillingen bare de gemte navne.
        const names = await fetchGuildDisplayNames(env, await fetchChannelGuildId(env, env.RNGDLE_CHANNEL_ID));
        standings = withCurrentNames(await getRngdleStandings(db, env.RNGDLE_CHANNEL_ID, banned), names, e => e._id);
    } finally {
        await client.close();
    }

    await fetch(`https://discord.com/api/v10/channels/${env.RNGDLE_CHANNEL_ID}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}` },
        body: JSON.stringify({
            content: fitRngdleAnnouncement(sections, standings),
            // Stillingen viser brugernes egne visningsnavne. "users" lader
            // podiets og rekordernes mentions pinge, men et navn der indeholder @everyone
            // eller en rolle kan ikke udløse et ping.
            allowed_mentions: { parse: ["users"] }
        })
    });
}

// --- Hjælpefunktioner ---
function getUniqueRandomNumbers() {
    const numbers = [0, 1, 2, 3];
    for (let i = numbers.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [numbers[i], numbers[j]] = [numbers[j], numbers[i]];
    }
    return numbers;
}

// Tager de 4 spillere i deres nuværende rækkefølge ([hold1, hold1, hold2, hold2])
// og returnerer en ny opstilling. Med 4 spillere findes der kun 3 mulige
// holdkombinationer, så en almindelig shuffle ville lande på de samme hold hver
// 3. gang. Derfor beholder vi p1 og giver ham en af de to spillere han IKKE
// spiller med nu — så er holdene garanteret anderledes.
function getRerolledTeams([p1, p2, p3, p4]) {
    return Math.random() < 0.5
        ? [p1, p3, p2, p4]
        : [p1, p4, p2, p3];
}

// Nummeret på den igangværende sæson: den efter den senest arkiverede i
// kollektionen, eller 1 når ingen er arkiveret endnu.
async function currentSeasonId(db, seasonsCollection, channelId) {
    const last = await db.collection(seasonsCollection)
        .findOne({ channelId }, { sort: { seasonId: -1 }, projection: { seasonId: 1 } });
    return (last?.seasonId ?? 0) + 1;
}

// --- Sæsonskifte ---

// Arkiverer kanalens rangliste som den igangværende sæson og tømmer den. Arkiv
// og sletning sker i én transaktion, så en fejl midtvejs ikke efterlader
// sæsonen både gemt og igangværende. Giver sæsonens nummer, eller null når
// ranglisten er tom.
async function archiveEloSeason(client, db, channelId, archivedAt = new Date()) {
    const seasonId = await currentSeasonId(db, PLAYERS_HISTORY_COLLECTION, channelId);
    const session = client.startSession();
    let archived = 0;
    try {
        await session.withTransaction(async () => {
            const players = await db.collection(PLAYERS_COLLECTION).find({ channelId }, { session }).toArray();
            archived = players.length;
            if (archived === 0) return;

            await db.collection(PLAYERS_HISTORY_COLLECTION).insertMany(
                players.map(p => ({ ...p, seasonId, archivedAt })), { session }
            );
            await db.collection(PLAYERS_COLLECTION).deleteMany({ channelId }, { session });
        });
    } finally {
        await session.endSession();
    }
    return archived > 0 ? seasonId : null;
}

// Én linje pr. spiller på en rangliste. Rækkerne skal være sorteret på feltet,
// bedste først. Spillere med samme rating deler plads, og pladsen efter dem
// springer tilsvarende over.
export function formatRankingRows(rows, ratingField, names) {
    let lastRating = null;
    let rank = 0;
    return rows.map((row, index) => {
        if (row[ratingField] !== lastRating) rank = index + 1;
        lastRating = row[ratingField];

        const fire = "🔥".repeat(Math.floor(row.winningStreak / 5));
        const poop = row.losingStreak >= 10 ? `💩` : "";
        return `${rankPrefix(rank - 1)}${currentName(names, row.playerId, row.name)}: ${row[ratingField]} ${fire}${poop}`;
    });
}

// Én linje pr. spiller med kampe, sejrsprocent og stime. Listen står alfabetisk
// efter det navn der faktisk bliver vist, så sorteringen hører til her og ikke i
// databasen.
export function formatStatsRows(rows, names) {
    return rows
        .map(row => ({ ...row, shown: currentName(names, row.playerId, row.name) }))
        .sort((a, b) => a.shown.localeCompare(b.shown))
        .map(row => {
            const matchesPlayed = row.wins + row.loses;
            const winRate = matchesPlayed > 0 ? ((row.wins / matchesPlayed) * 100).toFixed(2) : 0;
            let currentStreak = "-";
            if (row.winningStreak > 0) currentStreak = `W${row.winningStreak}`;
            else if (row.losingStreak > 0) currentStreak = `L${row.losingStreak}`;
            return `${row.shown} - MP: ${matchesPlayed}, WR: ${winRate}%, Streak: ${currentStreak}`;
        });
}

// Fordeler linjerne på så få beskeder som muligt uden at dele en linje: Discord
// afviser en besked over 2000 tegn.
export function splitIntoMessages(lines, limit = DISCORD_MESSAGE_LIMIT) {
    const messages = [];
    let current = [];
    for (const line of lines) {
        if (current.length > 0 && messageLength([...current, line].join('\n')) > limit) {
            messages.push(current.join('\n'));
            current = [];
        }
        current.push(line);
    }
    if (current.length > 0) messages.push(current.join('\n'));
    return messages;
}

// Slutstillingen for en afsluttet sæson som kanalbeskeder: double-ranglisten
// først, statistikken i sin egen besked bagefter.
export function formatSeasonEnd(seasonId, rows, names) {
    const byDouble = [...rows].sort((a, b) => b.doubleRanking - a.doubleRanking);
    return [
        ...splitIntoMessages([
            `🏁 **Season ${seasonId} is over!** Season ${seasonId + 1} starts now, and everyone is back at 1000.`,
            "",
            `🏆 **Double Ranking — Season ${seasonId}** 🏆`,
            "--------------------------------------",
            ...formatRankingRows(byDouble, "doubleRanking", names)
        ]),
        ...splitIntoMessages([`📊 **Stats — Season ${seasonId}** 📊`, ...formatStatsRows(rows, names)])
    ];
}

// Kanaler hvis sæson skifter af sig selv den 1. i måneden, som kommasepareret
// liste af kanal-ID'er i wrangler.toml. Tom streng = ingen.
function getMonthlyResetChannelIds(env) {
    return (env.MONTHLY_RESET_CHANNEL_IDS ?? "").split(',').map(s => s.trim()).filter(Boolean);
}

// Klokkeslættet i København hvor sæsonen skifter den 1. i måneden.
const MONTHLY_RESET_HOUR = 7;

// Måneden (ÅÅÅÅ-MM) når det er den 1. i København og klokken er blevet
// MONTHLY_RESET_HOUR, ellers null.
export function monthlyResetMonth(now) {
    const { dateKey, hour } = getCopenhagenParts(now);
    return dateKey.endsWith("-01") && hour >= MONTHLY_RESET_HOUR ? dateKey.slice(0, 7) : null;
}

// Kører på hvert cron-tick og gør kun noget den 1. i måneden fra kl. 7. Det
// første tick derefter skifter sæsonen; de senere er nye forsøg, hvis databasen
// eller Discord ikke svarede.
async function resetMonthlySeasons(env, now = new Date()) {
    const channelIds = getMonthlyResetChannelIds(env);
    if (!env.DISCORD_BOT_TOKEN || !env.MONGODB_URI || channelIds.length === 0) return;
    if (!monthlyResetMonth(now)) return;

    const client = await connectMongo(env);
    try {
        const db = client.db(DB_ELO_NAME);
        for (const channelId of channelIds) await runMonthlyReset(client, db, env, channelId, now);
    } finally {
        await client.close();
    }
}

// Sæsonskiftet for én kanal. Settings husker måneden, når skiftet er helt
// færdigt: arkiveret OG annonceret. Et tick der dør midtvejs sætter ingen
// markering, og det næste fortsætter hvor det slap: en sæson der er arkiveret i
// dag bliver annonceret, ikke arkiveret én gang til. Det gælder også en sæson
// admin selv har afsluttet med /reset-season samme dag.
export async function runMonthlyReset(client, db, env, channelId, now) {
    const month = monthlyResetMonth(now);
    if (!month) return;

    const settings = await db.collection(SETTINGS_COLLECTION).findOne({ channelId });
    if (settings?.monthlyResetMonth === month) return;

    const last = await db.collection(PLAYERS_HISTORY_COLLECTION)
        .findOne({ channelId }, { sort: { seasonId: -1 }, projection: { seasonId: 1, archivedAt: 1 } });
    const archivedToday = last && getCopenhagenParts(last.archivedAt).dateKey === getCopenhagenParts(now).dateKey;
    // Arkivet stemples med tickets tidspunkt, så "arkiveret i dag" er samme dag
    // for dette tick og for dem der kommer efter.
    const seasonId = archivedToday ? last.seasonId : await archiveEloSeason(client, db, channelId, now);

    // En tom rangliste har ingen sæson at afslutte og intet at annoncere.
    if (seasonId !== null) {
        const rows = await db.collection(PLAYERS_HISTORY_COLLECTION).find({ channelId, seasonId }).toArray();
        const names = await fetchGuildDisplayNames(env, await fetchChannelGuildId(env, channelId));
        for (const content of formatSeasonEnd(seasonId, rows, names)) {
            const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}` },
                // Beskeden viser spillernes egne visningsnavne, og de skal ikke
                // kunne pinge nogen.
                body: JSON.stringify({ content, allowed_mentions: { parse: [] } })
            });
            if (!res.ok) throw new Error(`Discord afviste sæsonannonceringen (${res.status}): ${await res.text()}`);
        }
    }

    await db.collection(SETTINGS_COLLECTION).updateOne(
        { channelId }, { $set: { monthlyResetMonth: month } }, { upsert: true }
    );
}

// --- Tilfældige hold ---

// Hvornår hver Elo-sæson sluttede. Kampene har intet sæsonnummer, så det er
// arkiveringen i /reset-season der trækker grænsen. Sorteret efter seasonId.
async function getEloSeasonEnds(db, channelId, session) {
    return db.collection(PLAYERS_HISTORY_COLLECTION).aggregate([
        { $match: { channelId } },
        { $group: { _id: "$seasonId", endedAt: { $min: "$archivedAt" } } },
        { $sort: { _id: 1 } },
        { $project: { _id: 0, seasonId: "$_id", endedAt: 1 } }
    ], { session }).toArray();
}

// Sæsonen der var i gang på tidspunktet: den første der sluttede bagefter, og
// ellers den igangværende, som er nummeret efter den senest arkiverede.
export function seasonAt(time, seasonEnds) {
    const season = seasonEnds.find(s => time < s.endedAt);
    return season ? season.seasonId : (seasonEnds.at(-1)?.seasonId ?? 0) + 1;
}

// Mongo-filter på _id for kampene i én sæson. Grænserne rundes op til hele
// sekunder, så de lander samme sted som seasonAt sætter dem ud fra kampens _id.
export function seasonGameIdFilter(seasonId, seasonEnds) {
    const toId = date => ObjectId.createFromTime(Math.ceil(date.getTime() / 1000));
    const start = seasonEnds.filter(s => s.seasonId < seasonId).at(-1)?.endedAt;
    const end = seasonEnds.find(s => s.seasonId === seasonId)?.endedAt;
    const range = {
        ...(start ? { $gte: toId(start) } : {}),
        ...(end ? { $lt: toId(end) } : {})
    };
    return Object.keys(range).length > 0 ? { _id: range } : {};
}

// Hvor mange gange hvert makkerpar er endt på hold sammen, flest først. Kun de
// hold kampen blev spillet med tæller: en reroll overskriver opstillingen, så de
// hold der blev rullet væk efterlader intet spor.
export function countRandomTeams(games) {
    const pairs = new Map();
    for (const g of games) {
        for (const team of [
            [{ playerId: g.playerId1, name: g.playerName1 }, { playerId: g.playerId2, name: g.playerName2 }],
            [{ playerId: g.playerId3, name: g.playerName3 }, { playerId: g.playerId4, name: g.playerName4 }]
        ]) {
            const key = teamPairKey(team[0].playerId, team[1].playerId);
            const pair = pairs.get(key) ?? { players: team, count: 0 };
            pair.count++;
            pairs.set(key, pair);
        }
    }
    return [...pairs.values()].sort((a, b) => b.count - a.count);
}

// Listen skæres nedefra, så den holder sig inden for én Discord-besked.
export function formatRandomTeams(heading, pairs, namesById, limit = DISCORD_MESSAGE_LIMIT) {
    const rows = pairs
        .map(p => ({
            count: p.count,
            label: p.players.map(pl => currentName(namesById, pl.playerId, pl.name)).join(' & ')
        }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
        .map(r => `**${r.count}×** ${r.label}`);
    if (rows.length === 0) return `${heading}\n\nNo random teams have been played yet.`;

    const content = shown => {
        const rest = rows.length - shown;
        return `${heading}\n\n${rows.slice(0, shown).join('\n')}` + (rest > 0 ? `\n…and ${rest} more` : "");
    };
    let shown = rows.length;
    while (shown > 1 && messageLength(content(shown)) > limit) shown--;
    return content(shown);
}

function calculateEloRatingDifference(playerRating, opponentRating, score, K = 32) {
    const expectedScore = 1 / (1 + Math.pow(10, (opponentRating - playerRating) / 400));
    return Math.round(K * (score - expectedScore));
}

// --- Holdstatistik ---

// Under 3 kampe siger en procent ikke noget: et par der har vundet sin ene kamp
// står ellers øverst med 100%.
export const TEAM_STATS_MIN_GAMES = 3;
const TEAM_STATS_TOP = 3;

// Sejr, uafgjort, nederlag. Uafgjort tæller som en halv sejr i procenten, ligesom
// i Elo-udregningen.
function emptyRecord() {
    return { games: 0, wins: 0, draws: 0, losses: 0 };
}

function addResult(record, score) {
    record.games++;
    if (score === 1) record.wins++;
    else if (score === 0) record.losses++;
    else record.draws++;
}

function winRate(record) {
    return record.games > 0 ? (record.wins + record.draws / 2) / record.games : 0;
}

// Samler de afgjorte doubler pr. makkerpar, pr. opgør mellem to par og pr.
// spiller. En kamp gemmer kun hvem der vandt, ikke cifrene. Eloen et par vandt
// eller tabte gemmes heller ikke, men regnes ud igen præcis som /accept gjorde:
// ud fra holdenes Elo da kampen startede.
export function computeTeamStats(games) {
    const pairs = new Map();
    const rivalries = new Map();
    const players = new Map();
    const bettors = new Map();
    const storedNames = new Map();

    for (const g of games) {
        const sides = [
            { ids: [g.playerId1, g.playerId2], names: [g.playerName1, g.playerName2], elo: g.teamElo1, score: g.team1Score },
            { ids: [g.playerId3, g.playerId4], names: [g.playerName3, g.playerName4], elo: g.teamElo2, score: g.team2Score }
        ];
        for (const side of sides) side.key = teamPairKey(...side.ids);

        sides.forEach((side, i) => {
            const opponent = sides[1 - i];
            side.ids.forEach((pid, j) => storedNames.set(pid, side.names[j]));

            const pair = pairs.get(side.key) ?? { key: side.key, playerIds: [...side.ids].sort(), elo: 0, ...emptyRecord() };
            addResult(pair, side.score);
            pair.elo += calculateEloRatingDifference(side.elo, opponent.elo, side.score, K);
            pairs.set(side.key, pair);

            for (const pid of side.ids) {
                const player = players.get(pid) ?? { ...emptyRecord(), opponents: new Map() };
                addResult(player, side.score);
                for (const oid of opponent.ids) {
                    const vs = player.opponents.get(oid) ?? emptyRecord();
                    addResult(vs, side.score);
                    player.opponents.set(oid, vs);
                }
                players.set(pid, player);
            }
        });

        // Udbetalingen gemmes heller ikke, men følger af holdets Elo-ændring
        // ligesom i settleBets. Kun kampe hvor væddemålene faktisk er gjort op.
        if (g.betsSettled) {
            for (const bet of g.bets ?? []) {
                const side = sides[bet.team - 1];
                const teamEloDiff = calculateEloRatingDifference(side.elo, sides[2 - bet.team].elo, side.score, K);
                const bettor = bettors.get(bet.playerId) ?? { playerId: bet.playerId, elo: 0, ...emptyRecord() };
                addResult(bettor, side.score);
                bettor.elo += calculateBetPayout(side.score, teamEloDiff);
                bettors.set(bet.playerId, bettor);
                if (!storedNames.has(bet.playerId)) storedNames.set(bet.playerId, bet.playerName);
            }
        }

        const [a, b] = [sides[0].key, sides[1].key].sort();
        const rivalryKey = `${a} vs ${b}`;
        const rivalry = rivalries.get(rivalryKey) ?? { keys: [a, b], games: 0, wins: { [a]: 0, [b]: 0 }, draws: 0 };
        rivalry.games++;
        const winner = sides.find(s => s.score === 1);
        if (winner) rivalry.wins[winner.key]++;
        else rivalry.draws++;
        rivalries.set(rivalryKey, rivalry);
    }

    // Kemi: hvor meget bedre parret klarer sig sammen end de to spillere gør i
    // gennemsnit med alle deres makkere i de samme kampe.
    for (const pair of pairs.values()) {
        const apart = pair.playerIds.reduce((sum, pid) => sum + winRate(players.get(pid)), 0) / 2;
        pair.chemistry = winRate(pair) - apart;
        pair.apart = apart;
    }

    return { games: games.length, pairs, rivalries, players, bettors, storedNames };
}

function formatTeamRecord(r) {
    return r.draws > 0 ? `${r.wins}W–${r.draws}D–${r.losses}L` : `${r.wins}W–${r.losses}L`;
}

// Fx "+24 Elo net (5W–2L in 7 bets)".
function formatBetRecord(b) {
    return `${b.elo > 0 ? "+" : ""}${b.elo} Elo net (${formatTeamRecord(b)} in ${plural(b.games, "bet")})`;
}

function formatPercent(rate) {
    return `${Math.round(rate * 100)}%`;
}

function plural(n, word) {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// En sektion med op til tre rækker, eller ingenting hvis ingen par kvalificerer
// sig — en tom overskrift er bare støj.
function teamStatsSection(title, rows) {
    if (rows.length === 0) return null;
    return `${title}\n${rows.slice(0, TEAM_STATS_TOP).map((row, i) => `${i + 1}. ${row}`).join('\n')}`;
}

// Hvilken periode statistikken dækker, som den skrives i svaret. seasonId null
// betyder alle sæsoner.
export function teamStatsScope(seasonId, currentSeasonId) {
    if (seasonId === null) return { title: "All seasons", during: "across all seasons", ongoing: true };
    if (seasonId === currentSeasonId) return { title: `Season ${seasonId}`, during: "this season", ongoing: true };
    return { title: `Season ${seasonId}`, during: `in season ${seasonId}`, ongoing: false };
}

function noDoublesYet(scope) {
    return scope.ongoing ? `No doubles have been played ${scope.during} yet.` : `No doubles were played ${scope.during}.`;
}

// nameOf(playerId) giver det navn spilleren vises med; teamNames er holdnavnene
// pr. pairKey.
export function formatTeamStats(stats, scope, nameOf, teamNames) {
    const heading = `👥 **Team stats — ${scope.title}** 👥`;
    if (stats.games === 0) return `${heading}\n${noDoublesYet(scope)}`;

    const label = key => {
        const players = stats.pairs.get(key).playerIds.map(nameOf).join(' & ');
        const name = teamNames.get(key);
        return name ? `**${name}** (${players})` : players;
    };
    const pairs = [...stats.pairs.values()];
    const qualified = pairs.filter(p => p.games >= TEAM_STATS_MIN_GAMES);
    const byName = (a, b) => label(a.key).localeCompare(label(b.key));

    const sections = [
        teamStatsSection("🤝 **Most picked**", [...pairs]
            .sort((a, b) => b.games - a.games || byName(a, b))
            .map(p => `${label(p.key)} — ${plural(p.games, "game")}`)),
        teamStatsSection(`🏆 **Best win rate** (min. ${TEAM_STATS_MIN_GAMES} games)`, [...qualified]
            .sort((a, b) => winRate(b) - winRate(a) || b.games - a.games || byName(a, b))
            .map(p => `${label(p.key)} — ${formatPercent(winRate(p))} (${formatTeamRecord(p)})`)),
        teamStatsSection("📈 **Most Elo won together**", pairs
            .filter(p => p.elo > 0)
            .sort((a, b) => b.elo - a.elo || byName(a, b))
            .map(p => `${label(p.key)} — +${p.elo} Elo in ${plural(p.games, "game")}`)),
        teamStatsSection("💰 **Best bettors on doubles** (Elo won minus lost with /bet)", [...stats.bettors.values()]
            .filter(b => b.elo > 0)
            .sort((a, b) => b.elo - a.elo || nameOf(a.playerId).localeCompare(nameOf(b.playerId)))
            .map(b => `${nameOf(b.playerId)} — ${formatBetRecord(b)}`)),
        teamStatsSection("⚔️ **Biggest rivalries**", [...stats.rivalries.values()]
            .filter(r => r.games >= 2)
            .sort((a, b) => b.games - a.games)
            .map(r => {
                const [a, b] = r.keys;
                const draws = r.draws > 0 ? `, ${plural(r.draws, "draw")}` : "";
                return `${label(a)} ${r.wins[a]}–${r.wins[b]} ${label(b)}${draws}`;
            })),
        teamStatsSection(`🧪 **Best chemistry** (win rate together vs. with everyone else, min. ${TEAM_STATS_MIN_GAMES} games)`, qualified
            .filter(p => p.chemistry > 0)
            .sort((a, b) => b.chemistry - a.chemistry || byName(a, b))
            .map(p => `${label(p.key)} — +${Math.round(p.chemistry * 100)} pts (${formatPercent(winRate(p))} together, ${formatPercent(p.apart)} on average)`))
    ].filter(Boolean);

    // Lange navne kan skubbe beskeden over Discords grænse. Så ryger de
    // nederste sektioner frem for hele svaret.
    const content = () => [
        `${heading}\n${plural(stats.games, "double")} played ${scope.during}`,
        ...sections,
        "See a player's partners with **/team-stats player:@someone**, a past season with **season:<number>** or everything with **all-seasons:True**."
    ].join('\n\n');
    while (sections.length > 1 && messageLength(content()) > DISCORD_MESSAGE_LIMIT) sections.pop();
    return content();
}

export function formatPlayerTeamStats(stats, scope, playerId, nameOf, teamNames) {
    const heading = `👥 **${nameOf(playerId)}'s teams — ${scope.title}** 👥`;
    const player = stats.players.get(playerId);
    const bettor = stats.bettors.get(playerId);
    const betLine = bettor ? `💰 Bets: ${formatBetRecord(bettor)}` : null;
    if (!player) return [`${heading}\n${noDoublesYet(scope)}`, betLine].filter(Boolean).join('\n\n');

    const partners = [...stats.pairs.values()]
        .filter(p => p.playerIds.includes(playerId))
        .map(p => {
            const mateId = p.playerIds.find(pid => pid !== playerId);
            const name = teamNames.get(p.key);
            return { ...p, label: `${nameOf(mateId)}${name ? ` (**${name}**)` : ""}` };
        });
    const qualified = partners.filter(p => p.games >= TEAM_STATS_MIN_GAMES);
    const byRate = [...qualified].sort((a, b) => winRate(b) - winRate(a) || b.games - a.games);

    const lines = [];
    const mostPlayed = [...partners].sort((a, b) => b.games - a.games || winRate(b) - winRate(a))[0];
    lines.push(`🤝 Most played with: ${mostPlayed.label} — ${plural(mostPlayed.games, "game")}, ${formatTeamRecord(mostPlayed)}`);
    if (byRate.length > 0) {
        const best = byRate[0];
        lines.push(`🏆 Best partner: ${best.label} — ${formatPercent(winRate(best))} (${formatTeamRecord(best)})`);
    }
    if (byRate.length > 1) {
        const worst = byRate.at(-1);
        lines.push(`💀 Worst partner: ${worst.label} — ${formatPercent(winRate(worst))} (${formatTeamRecord(worst)})`);
    }
    if (byRate.length === 0) lines.push(`Best and worst partner show up after ${TEAM_STATS_MIN_GAMES} games with the same partner.`);

    // Nemesis: modstanderen man har tabt flest gange til.
    const nemesis = [...player.opponents.entries()]
        .filter(([, vs]) => vs.losses > 0)
        .sort(([, a], [, b]) => b.losses - a.losses || a.wins - b.wins)[0];
    if (nemesis) {
        const [nemesisId, vs] = nemesis;
        lines.push(`😈 Nemesis: ${nameOf(nemesisId)} — beat you ${plural(vs.losses, "time")} (you are ${formatTeamRecord(vs)} against them)`);
    }
    if (betLine) lines.push(betLine);

    return [
        heading,
        `${plural(player.games, "double")} with ${plural(partners.length, "partner")}: ${formatTeamRecord(player)} (${formatPercent(winRate(player))})`,
        "",
        ...lines
    ].join('\n');
}

// --- Wordle ---

// Dagsresultaterne gemmes som ét dokument pr. dag (kilden) og ét pr. spiller
// (ranglisten). Dagsdokumentet er også det der gør indlæsningen idempotent: det
// findes præcis når dagen er læst ind, så den samme besked kan aldrig give point
// to gange.
const WORDLE_DAYS_COLLECTION = "WordleDays";
const WORDLE_PLAYERS_COLLECTION = "WordlePlayers";

// Wordle-appen poster mellem 07:00 og 09:00 i København, men tidspunktet
// varierer. Cron'en kigger derfor hvert 5. minut hen over morgenen (se
// wrangler.toml), så stillingen kommer lige efter appens besked. Vi henter 50
// beskeder tilbage, så en dag ikke går tabt hvis et cron-tick fejler.
const WORDLE_HISTORY_LIMIT = 50;
const WORDLE_LEADERBOARD_LIMIT = 15;

// Bandlyste spillere står som kommasepareret liste af Discord-bruger-ID'er i
// wrangler.toml, ligesom RNGDLE_BANNED_IDS. Tom streng = ingen bandlyste.
function getBannedWordleIds(env) {
    return new Set((env.WORDLE_BANNED_IDS ?? "").split(',').map(s => s.trim()).filter(Boolean));
}

// Virker på dagens resultater, stillingen og arkiverede sæsoner: alle har playerId.
export function withoutBannedWordlePlayers(entries, bannedIds) {
    return bannedIds?.size ? entries.filter(e => !bannedIds.has(e.playerId)) : entries;
}

// Ét dagsdokument pr. kanal pr. dag. Det unikke indeks er det der faktisk
// håndhæver reglen — to samtidige cron-tick kan ikke begge indlæse samme dag.
let wordleDayIndexEnsured = null;
function ensureWordleDayIndex(db) {
    if (!wordleDayIndexEnsured) {
        wordleDayIndexEnsured = db.collection(WORDLE_DAYS_COLLECTION)
            .createIndex({ channelId: 1, dateKey: 1 }, { unique: true })
            .catch(err => { wordleDayIndexEnsured = null; throw err; });
    }
    return wordleDayIndexEnsured;
}

// Beskeden siger "Here are yesterday's results", så gåden hører til dagen før
// beskeden. Uden det forskub ville stillingen stå en dag forkert.
export function wordlePuzzleDateKey(timestamp) {
    return getCopenhagenParts(new Date(Date.parse(timestamp) - 24 * 60 * 60 * 1000)).dateKey;
}

// Navneopslag begge veje fra ét medlemskald: id -> visningsnavn til ranglisten,
// og navn -> id til de deltagere Wordle skriver som ren tekst (@Tobis). Alle tre
// navneformer lægges ind, for vi ved ikke hvilken af dem appen bruger.
export function buildWordleNameIndex(members) {
    const byId = new Map();
    const byName = new Map();
    for (const m of members) {
        byId.set(m.user.id, memberDisplayName(m));
        for (const name of [m.nick, m.user.global_name, m.user.username]) {
            if (name) byName.set(name.toLowerCase(), m.user.id);
        }
    }
    return { byId, byName };
}

async function fetchWordleNameIndex(env, guildId) {
    if (!env.DISCORD_BOT_TOKEN || !guildId) return null;

    const res = await fetch(
        `https://discord.com/api/v10/guilds/${guildId}/members?limit=1000`,
        { headers: { "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}` } }
    );
    if (!res.ok) {
        // Uden navneopslaget kan tekst-mentions ikke kobles til en spiller, og
        // så ville dagen blive gemt halv — og en halv dag kan ikke rettes
        // bagefter, for dagen tælles som indlæst. Hellere springe over og prøve
        // igen i morgen, hvor de 50 beskeder stadig rummer dagen.
        console.log(`Wordle: kunne ikke hente servermedlemmer (${res.status}) — springer indlæsningen over`);
        return null;
    }
    return buildWordleNameIndex(await res.json());
}

async function fetchWordleMessages(env) {
    const res = await fetch(
        `https://discord.com/api/v10/channels/${env.WORDLE_CHANNEL_ID}/messages?limit=${WORDLE_HISTORY_LIMIT}`,
        { headers: { "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}` } }
    );
    if (!res.ok) {
        console.log(`Wordle: kunne ikke læse kanalen (${res.status})`);
        return [];
    }
    // Ældste først: Elo afhænger af hvad spillerne stod i da dagen blev spillet,
    // så dagene skal afregnes i samme rækkefølge som de blev spillet.
    return (await res.json())
        .filter(m => m.author?.id === WORDLE_APP_ID)
        .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

// Gemmer dagen som "endnu ikke afregnet". Findes den allerede, returneres null —
// så har dagen fået sine point, og der er intet at gøre.
async function claimWordleDay(db, channelId, day) {
    const doc = {
        channelId, dateKey: day.dateKey, messageId: day.messageId,
        results: day.results, unresolved: day.unresolved, streak: day.streak,
        eloApplied: false, createdAt: new Date()
    };
    try {
        await db.collection(WORDLE_DAYS_COLLECTION).insertOne(doc);
        return doc;
    } catch (err) {
        // 11000 = unique index violation, dvs. dagen er læst ind før.
        if (err.code !== 11000) throw err;
        return null;
    }
}

// Afregner én dag: point og statistik til alle deltagere. Flaget sættes
// allersidst, så en dag der går i stykken midtvejs bliver taget med næste gang
// i stedet for at være tabt.
//
// Bandlyste tages ud før udregningen, ikke bagefter: en snyder skal hverken få
// point eller tage point fra dem vedkommende slog. Dagsdokumentets results
// bevarer hele feltet, som Wordle skrev det.
async function applyWordleDay(db, channelId, day, namesById, bannedIds) {
    const results = withoutBannedWordlePlayers(day.results, bannedIds);
    const ids = results.map(r => r.playerId);
    const existing = await db.collection(WORDLE_PLAYERS_COLLECTION)
        .find({ channelId, playerId: { $in: ids } }).toArray();
    const ratings = new Map(existing.map(p => [p.playerId, p.rating]));

    const updates = wordleEloUpdates(results, playerId => ratings.get(playerId) ?? WORDLE_START_RATING);

    // bulkWrite afviser en tom liste, og en dag med kun bandlyste har ingen at
    // give point.
    if (updates.length > 0) await db.collection(WORDLE_PLAYERS_COLLECTION).bulkWrite(updates.map(u => {
        const inc = wordleStatsIncrement(u);
        return {
            updateOne: {
                filter: { channelId, playerId: u.playerId },
                update: {
                    // Rating sættes, ikke lægges til: den nye værdi er regnet
                    // ud fra det spilleren stod i, da dagen blev afregnet, og
                    // en ny spiller starter på WORDLE_START_RATING. Cron'en er
                    // den eneste der skriver her, og en dag kan kun afregnes én
                    // gang (claimWordleDay), så der er ingen samtidig skrivning
                    // at tabe. Tællerne bruger $inc, for de lægger sig oven på
                    // det der allerede står — og et manglende felt starter på 0.
                    $set: {
                        rating: u.rating,
                        name: namesById?.get(u.playerId) ?? u.name ?? u.playerId,
                        lastDateKey: day.dateKey
                    },
                    $inc: {
                        days: inc.days, wins: inc.wins,
                        solved: inc.solved, failed: inc.failed, solvedGuesses: inc.solvedGuesses,
                        [`distribution.${wordleScoreLabel(u.guesses)}`]: 1
                    }
                },
                upsert: true
            }
        };
    }));

    await db.collection(WORDLE_DAYS_COLLECTION).updateOne(
        { channelId, dateKey: day.dateKey },
        {
            $set: {
                eloApplied: true,
                updates: updates.map(u => ({
                    playerId: u.playerId, name: u.name, guesses: u.guesses,
                    delta: u.delta, rating: u.rating, rank: u.rank, won: u.won
                }))
            }
        }
    );
    return updates;
}

// Læser Wordle-appens beskeder, gemmer de dage vi ikke har set før, og annoncerer
// den nyeste sammen med stillingen. Kører på hvert cron-tick og gør kun noget når
// der ligger en ny eller uafregnet dag, så en dag annonceres præcis én gang.
async function ingestWordleResults(env) {
    if (!env.DISCORD_BOT_TOKEN || !env.WORDLE_CHANNEL_ID || !env.MONGODB_URI) return;

    const messages = (await fetchWordleMessages(env)).filter(m => hasWordleResultLines(m.content));
    if (messages.length === 0) return;

    const client = await connectMongo(env);
    let announcement = null;
    try {
        const db = client.db(DB_ELO_NAME);
        await ensureWordleDayIndex(db);

        // Uafregnede dage fra et afbrudt gennemløb kommer først: nye dage skal
        // ikke lægges oven på en stilling der mangler dem.
        const days = await db.collection(WORDLE_DAYS_COLLECTION)
            .find({ channelId: env.WORDLE_CHANNEL_ID, eloApplied: false })
            .sort({ dateKey: 1 }).toArray();

        // De fleste tick finder ingen ny dag. Medlemslisten hentes først når der
        // er noget at afregne, så de tomme tick koster ét Discord-kald og to
        // databaseopslag.
        const seen = new Set((await db.collection(WORDLE_DAYS_COLLECTION)
            .find(
                { channelId: env.WORDLE_CHANNEL_ID, dateKey: { $in: messages.map(m => wordlePuzzleDateKey(m.timestamp)) } },
                { projection: { dateKey: 1 } }
            ).toArray()).map(d => d.dateKey));
        const hasNewDay = messages.some(m => !seen.has(wordlePuzzleDateKey(m.timestamp)));
        if (days.length === 0 && !hasNewDay) return;

        const names = await fetchWordleNameIndex(env, await fetchChannelGuildId(env, env.WORDLE_CHANNEL_ID));
        if (!names) return;

        for (const message of messages) {
            const parsed = parseWordleMessage(message.content, names.byName);
            if (!parsed) continue;
            const dateKey = wordlePuzzleDateKey(message.timestamp);
            if (days.some(d => d.dateKey === dateKey)) continue;
            const claimed = await claimWordleDay(db, env.WORDLE_CHANNEL_ID, { ...parsed, dateKey, messageId: message.id });
            if (claimed) days.push(claimed);
        }

        const banned = getBannedWordleIds(env);
        let newest = null;
        for (const day of days.sort((a, b) => a.dateKey.localeCompare(b.dateKey))) {
            if (day.unresolved?.length) {
                console.log(`Wordle ${day.dateKey}: kunne ikke genkende ${day.unresolved.join(', ')}`);
            }
            newest = { day, updates: await applyWordleDay(db, env.WORDLE_CHANNEL_ID, day, names.byId, banned) };
        }
        // En dag med kun bandlyste har intet at annoncere.
        if (!newest?.updates.length) return;

        const standings = withCurrentNames(
            await getWordleStandings(db, env.WORDLE_CHANNEL_ID, banned), names.byId
        );
        announcement = fitWordleAnnouncement(formatWordleDay(newest.day, newest.updates, names.byId), standings);
    } finally {
        await client.close();
    }

    await fetch(`https://discord.com/api/v10/channels/${env.WORDLE_CHANNEL_ID}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}` },
        // Beskeden viser spillernes egne visningsnavne, og de skal ikke kunne
        // pinge nogen — hverken en bruger eller @everyone.
        body: JSON.stringify({ content: announcement, allowed_mentions: { parse: [] } })
    });
}

async function getWordleStandings(db, channelId, bannedIds) {
    const filter = { channelId };
    if (bannedIds?.size) filter.playerId = { $nin: [...bannedIds] };
    return db.collection(WORDLE_PLAYERS_COLLECTION)
        .find(filter)
        .sort({ rating: -1, wins: -1 })
        .toArray();
}

// Snittet regnes kun på løste ord (se wordleStatsIncrement), så en spiller der
// kun har X'er har intet snit at vise.
export function wordleAverage(player) {
    return player.solved > 0 ? player.solvedGuesses / player.solved : null;
}

// --- Wordle-sæsoner ---

// Én sæson er ét dokument: den endelige stilling som den stod da admin
// nulstillede, plus hvilke dage den dækkede. Spillerne slettes fra WordlePlayers,
// så alle starter forfra på WORDLE_START_RATING fra næste dags resultat — ligesom
// /reset-season for Elo-ranglisten. Dagsdokumenterne bliver stående: de er
// kilden, og en dag kan alligevel aldrig afregnes to gange.
const WORDLE_SEASONS_COLLECTION = "WordleSeasons";

// Stillingen udelades: listen skal kun vise vinderen, og en sæsons stilling er
// det tungeste i dokumentet. Der hentes én række ekstra pr. bandlyst, så der
// stadig er en vinder tilbage når de bandlyste er sorteret fra.
async function getWordleSeasons(db, channelId, bannedIds) {
    return db.collection(WORDLE_SEASONS_COLLECTION)
        .find({ channelId }, { projection: { standings: { $slice: 1 + (bannedIds?.size ?? 0) } } })
        .sort({ seasonId: 1 })
        .toArray();
}

// Den igangværende sæson står ikke i kollektionen: den er de afregnede dage
// efter den senest arkiverede sæsons sidste dag, og nummeret efter dens.
async function currentWordleSeason(db, channelId, seasons) {
    const last = seasons.at(-1);
    const filter = { channelId, eloApplied: true, ...(last?.to ? { dateKey: { $gt: last.to } } : {}) };
    const dateKeys = await db.collection(WORDLE_DAYS_COLLECTION)
        .find(filter, { projection: { dateKey: 1 } })
        .map(d => d.dateKey)
        .toArray();
    return { seasonId: (last?.seasonId ?? 0) + 1, ...wordleSeasonSpan(dateKeys) };
}

export function wordleSeasonSpan(dateKeys) {
    if (dateKeys.length === 0) return { from: null, to: null, days: 0 };
    const sorted = [...dateKeys].sort();
    return { from: sorted[0], to: sorted.at(-1), days: sorted.length };
}

// Arkiv og sletning sker i én transaktion, så en fejl midtvejs ikke efterlader
// sæsonen både gemt og igangværende. Null når der ikke er nogen at arkivere.
async function archiveWordleSeason(client, db, channelId, bannedIds) {
    const seasons = await getWordleSeasons(db, channelId);
    const current = await currentWordleSeason(db, channelId, seasons);
    const standings = await getWordleStandings(db, channelId, bannedIds);
    if (standings.length === 0) return null;

    const season = {
        channelId,
        seasonId: current.seasonId,
        from: current.from,
        to: current.to,
        days: current.days,
        standings: standings.map(({ _id, ...player }) => player),
        archivedAt: new Date()
    };
    const session = client.startSession();
    try {
        await session.withTransaction(async () => {
            await db.collection(WORDLE_SEASONS_COLLECTION).insertOne(season, { session });
            await db.collection(WORDLE_PLAYERS_COLLECTION).deleteMany({ channelId }, { session });
        });
    } finally {
        await session.endSession();
    }
    return season;
}

function wordleSeasonTitle(season) {
    return `🟩 **Wordle leaderboard — season ${season.seasonId}** 🟩`;
}

function wordleSeasonDays(season) {
    return `${season.days} ${season.days === 1 ? 'day' : 'days'}`;
}

export function formatWordleSeasonList(seasons, current, namesById, bannedIds) {
    const lines = seasons.map(s => {
        const span = s.days ? `${s.from} → ${s.to} (${wordleSeasonDays(s)})` : 'no days';
        const winner = withoutBannedWordlePlayers(s.standings ?? [], bannedIds)[0];
        const crown = winner ? ` — 👑 ${namesById?.get(winner.playerId) ?? winner.name}` : '';
        return `**Season ${s.seasonId}** — ${span}${crown}`;
    });
    const currentSpan = current.days ? `since ${current.from} (${wordleSeasonDays(current)})` : 'no days yet';
    lines.push(`**Season ${current.seasonId}** (current) — ${currentSpan}`);

    return "🟩 **Wordle seasons** 🟩\n" +
        "--------------------------------------\n" +
        lines.join('\n') +
        "\n\nSee a past season with **/wordle-ranking season:<number>**.";
}

export function formatWordleSeasonEnd(season, namesById) {
    const board = formatWordleLeaderboard(
        withCurrentNames(season.standings, namesById), WORDLE_LEADERBOARD_LIMIT,
        `🟩 **Wordle — season ${season.seasonId} is over!** 🟩`
    );
    return `${board}\n\nSeason ${season.seasonId + 1} starts now — everyone is back at ${WORDLE_START_RATING}.`;
}

export function formatWordleLeaderboard(standings, limit = WORDLE_LEADERBOARD_LIMIT, title = "🟩 **Wordle leaderboard** 🟩") {
    return formatRngdleBoard(title, standings, (p, i) => {
        const avg = wordleAverage(p);
        const days = `${p.days} ${p.days === 1 ? 'day' : 'days'}`;
        return `${rankPrefix(i)}${p.name} — **${p.rating}** (${days}, ${p.wins} 👑${avg ? `, avg ${avg.toFixed(2)}` : ''})`;
    }, limit);
}

// Dagens resultat med pointændringen pr. spiller. Bedste resultat øverst.
export function formatWordleDay(day, updates, namesById) {
    const rows = [...updates].sort((a, b) => a.guesses - b.guesses || b.delta - a.delta);
    const lines = rows.map(u => {
        const name = namesById?.get(u.playerId) ?? u.name ?? u.playerId;
        const sign = u.delta > 0 ? '+' : '';
        return `${u.won ? '👑 ' : ''}**${wordleScoreLabel(u.guesses)}** ${name} (${sign}${u.delta} → ${u.rating})`;
    });

    const heading = day.streak
        ? `🟩 **Wordle — ${day.dateKey}** 🟩  🔥 ${day.streak} day group streak`
        : `🟩 **Wordle — ${day.dateKey}** 🟩`;

    return [`${heading}\n${lines.join('\n')}`];
}

export function formatWordlePlayerStats(player, namesById) {
    const avg = wordleAverage(player);
    const dist = WORDLE_SCORE_KEYS.map(k => `${k}: ${player.distribution?.[k] ?? 0}`).join('  ');

    return [
        `📊 **Wordle stats — ${namesById?.get(player.playerId) ?? player.name}** 📊`,
        "--------------------------------------",
        `Rating: **${player.rating}**`,
        `Days played: **${player.days}** (${player.wins} 👑)`,
        `Solved: **${player.solved}** of ${player.days}${player.failed ? ` — ${player.failed} failed` : ''}`,
        `Average guesses: ${avg ? `**${avg.toFixed(2)}**` : '—'}`,
        dist
    ].join('\n');
}

const WORDLE_SCORE_KEYS = ['1/6', '2/6', '3/6', '4/6', '5/6', '6/6', 'X/6'];

// Dagsbeskeden må ikke sprænge Discords grænse på 2000 tegn. Dagens resultat er
// det vigtigste, så stillingen skæres nedefra — og falder hele stillingen væk,
// står dagen der stadig.
export function fitWordleAnnouncement(sections, standings, limit = DISCORD_MESSAGE_LIMIT) {
    const build = rows =>
        [...sections, rows ? formatWordleLeaderboard(standings, rows) : null].filter(Boolean).join('\n\n');

    const maxRows = Math.min(WORDLE_LEADERBOARD_LIMIT, standings.length);
    for (let rows = maxRows; rows >= 0; rows--) {
        const content = build(rows);
        if (messageLength(content) <= limit) return content;
    }
    return sections[0];
}
