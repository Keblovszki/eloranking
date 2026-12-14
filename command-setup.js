// Læser hemmeligheder fra miljøvariabler — commit ALDRIG din bot-token!
// Sæt dem før du kører scriptet, fx:
//   APP_ID=... BOT_TOKEN=... node command-setup.js   (Git Bash / Linux / macOS)
//   $env:APP_ID="..."; $env:BOT_TOKEN="..."; node command-setup.js   (PowerShell)
const APP_ID = process.env.APP_ID;
const BOT_TOKEN = process.env.BOT_TOKEN;

if (!APP_ID || !BOT_TOKEN) {
    console.error("❌ Mangler APP_ID og/eller BOT_TOKEN som miljøvariabler. Se README.md.");
    process.exit(1);
}

const ALL_COMMANDS = [
    { name: "join-ranking", description: "Join the ranking system", type: 1 },
    { name: "play", description: "Join a random double game", type: 1 },
    { name: "reroll", description: "Shuffle the teams in your random double game", type: 1 },
    { name: "blind-season-toggle", description: "Admin: Toggle blind season", type: 1 },
    { name: "force-cancel", description: "Admin: Reset all games", type: 1 },
    { name: "reset-season", description: "Admin: Start a new season", type: 1 },
    { name: "cancel", description: "Cancel your current game", type: 1 },
    { name: "accept", description: "Accept the reported result", type: 1 },
    { name: "reject", description: "Reject the reported result", type: 1 },
    { name: "help", description: "Learn how the bot works", type: 1 },
    { name: "roll", description: "RNGdle: roll your number of the day", type: 1 },
    {
        name: "roll-ranking",
        description: "RNGdle: see the leaderboards",
        type: 1,
        options: [
            {
                name: "board", description: "Which leaderboard to see (default: EP standings)", type: 3, required: false,
                choices: [
                    { name: "EP standings", value: "standings" },
                    { name: "Highest rolls", value: "highest" },
                    { name: "Lowest rolls", value: "lowest" },
                    { name: "Today", value: "daily" }
                ]
            },
            { name: "season", description: "A specific season (default: the current one)", type: 4, required: false, min_value: 1 },
            { name: "all-seasons", description: "Count every season together", type: 5, required: false }
        ]
    },
    {
        name: "roll-stats",
        description: "RNGdle: see a player's stats",
        type: 1,
        options: [
            { name: "player", description: "Whose stats to see (default: yourself)", type: 6, required: false },
            { name: "season", description: "A specific season (default: the current one)", type: 4, required: false, min_value: 1 },
            { name: "all-seasons", description: "Count every season together", type: 5, required: false }
        ]
    },
    {
        name: "roll-history",
        description: "RNGdle: see a player's roll history",
        type: 1,
        options: [{ name: "player", description: "Whose history to see (default: yourself)", type: 6, required: false }]
    },
    {
        name: "wordle-ranking",
        description: "Wordle: see the leaderboard",
        type: 1,
        options: [{ name: "season", description: "A past season to see (default: the current one)", type: 4, required: false }]
    },
    { name: "wordle-seasons", description: "Wordle: see every season so far", type: 1 },
    { name: "wordle-reset-season", description: "Admin: end the Wordle season and start a new one", type: 1 },
    {
        name: "wordle-stats",
        description: "Wordle: see a player's stats",
        type: 1,
        options: [{ name: "player", description: "Whose stats to see (default: yourself)", type: 6, required: false }]
    },
    { name: "wordle-day", description: "Wordle: see the latest day's results", type: 1 },
    { name: "single-ranking", description: "See the single ranking", type: 1 },
    { name: "double-ranking", description: "See the double ranking", type: 1 },
    { name: "play-single", description: "Challenge someone to a single match", type: 1 },
    { name: "matches-overview", description: "See the status of current matches", type: 1 },
    { name: "stats", description: "See statistics for the current season", type: 1 },
    {
        name: "team-stats",
        description: "See which doubles teams win, play and click the most",
        type: 1,
        options: [
            { name: "player", description: "See one player's partners and nemesis instead", type: 6, required: false },
            { name: "season", description: "A specific season (default: the current one)", type: 4, required: false, min_value: 1 },
            { name: "all-seasons", description: "Count every season together", type: 5, required: false }
        ]
    },
    {
        name: "single-accepted",
        description: "Accept a single challenge",
        type: 1,
        options: [{ name: "creator", description: "The creator of the challenge", type: 6, required: true }]
    },
    {
        name: "play-double",
        description: "Create a double match with your partner",
        type: 1,
        options: [{ name: "partner", description: "Your partner", type: 6, required: true }]
    },
    {
        name: "double-accepted",
        description: "Accept a double challenge",
        type: 1,
        options: [
            { name: "partner", description: "Your partner", type: 6, required: true },
            { name: "creator", description: "The creator of the challenge", type: 6, required: true }
        ]
    },
    {
        name: "bet",
        description: "Bet on a team in a match you are not playing in",
        type: 1,
        options: [
            {
                name: "team", description: "Which team do you think wins?", type: 4, required: true,
                min_value: 1, max_value: 2, autocomplete: true
            },
            { name: "match", description: "Match number — only needed if several matches are running", type: 4, required: false, min_value: 1, autocomplete: true }
        ]
    },
    {
        name: "season-ranking",
        description: "See a previous season ranking",
        type: 1,
        options: [{ name: "season", description: "Which season to see (e.g. 1)", type: 4, required: true }]
    },
    {
        name: "set-team-name",
        description: "Name the team you and your teammate make up in this channel",
        type: 1,
        options: [
            { name: "teammate", description: "Who you play with", type: 6, required: true },
            { name: "name", description: "The team name — leave empty to clear it", type: 3, required: false }
        ]
    },
    {
        name: "team-name",
        description: "See what you and a teammate are called",
        type: 1,
        options: [{ name: "teammate", description: "Who you play with", type: 6, required: true }]
    },
    { name: "team-list", description: "See every named team in this channel", type: 1 },
    {
        name: "random-teams",
        description: "See how often each pair has ended up together in /play",
        type: 1,
        options: [{ name: "season", description: "One season only (default: all seasons)", type: 4, required: false }]
    },
    {
        name: "result",
        description: "Report the match result",
        type: 1,
        options: [
            { name: "team_1_score", description: "Team 1 points", type: 4, required: true, autocomplete: true },
            { name: "team_2_score", description: "Team 2 points", type: 4, required: true, autocomplete: true }
        ]
    }
];

async function installCommands() {
    console.log("Sender kommandoer til Discord...");

    const url = `https://discord.com/api/v10/applications/${APP_ID}/commands`;

    const response = await fetch(url, {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bot ${BOT_TOKEN}`
        },
        body: JSON.stringify(ALL_COMMANDS)
    });

    if (response.ok) {
        console.log("✅ Succes! Menuen er opdateret i Discord.");
    } else {
        console.error("❌ Fejl:", await response.text());
    }
}

installCommands();