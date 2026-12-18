# Elo Ranking Discord Bot

En Discord-bot der holder styr på Elo-ranking for single- og double-kampe. Bygget som en
[Cloudflare Worker](https://developers.cloudflare.com/workers/) med
[discord-interactions](https://github.com/discord/discord-interactions-js) og MongoDB som database.

## Funktioner

- Elo-ranking for både single- og double-kampe
- Sæsoner med historik og statistik
- Udfordringer, resultatrapportering og accept/afvis-flow, og `/undo-result` af et resultat der blev accepteret forkert
- Væddemål (`/bet`): tilskuere kan satse på et hold i en igangværende kamp og vinde eller tabe
  20 % af holdets Elo-ændring (mindst 1 point)
- Holdnavne, som et makkerpar selv sætter pr. kanal
- Holdstatistik: de mest vindende, mest valgte og bedst matchede makkerpar i sæsonen, og hvem der vinder mest på `/bet`
- Wordle-rangliste bygget på gruppens daglige resultat fra Wordle-appen
- Admin-kommandoer (nulstil sæson, annullér kampe m.m.)

## Tech stack

| Del          | Teknologi                          |
| ------------ | ---------------------------------- |
| Runtime      | Cloudflare Workers                 |
| Discord      | `discord-interactions`             |
| Database     | MongoDB (`mongodb` driver)         |
| Deploy/dev   | Wrangler                           |

## Kom i gang (lokal udvikling)

### 1. Forudsætninger

- [Node.js](https://nodejs.org/) (LTS)
- En [Cloudflare-konto](https://dash.cloudflare.com/) (gratis)
- En [Discord-applikation](https://discord.com/developers/applications)
- En [MongoDB-database](https://www.mongodb.com/atlas) (fx gratis MongoDB Atlas)

### 2. Klon og installér

```bash
git clone https://github.com/<dit-brugernavn>/eloranking.git
cd eloranking
npm install
```

### 3. Opsæt hemmeligheder

Kopiér eksempelfilen og udfyld dine egne værdier:

```bash
cp .dev.vars.example .dev.vars
```

`.dev.vars` er ignoreret af git og bliver aldrig committet. Du skal bruge:

| Variabel             | Hvor finder jeg den?                                                        |
| -------------------- | --------------------------------------------------------------------------- |
| `DISCORD_PUBLIC_KEY` | Discord Developer Portal → din app → **General Information** → Public Key    |
| `MONGODB_URI`        | MongoDB Atlas → **Connect** → connection string                             |

### 4. Kør lokalt

```bash
npx wrangler dev
```

### 5. Registrér slash-kommandoer i Discord

`command-setup.js` sender kommando-listen til Discord. Kør den med dine hemmeligheder som
miljøvariabler (**commit dem aldrig**):

```bash
# Git Bash / Linux / macOS
APP_ID=din_app_id BOT_TOKEN=din_bot_token node command-setup.js
```

```powershell
# PowerShell (Windows)
$env:APP_ID="din_app_id"; $env:BOT_TOKEN="din_bot_token"; node command-setup.js
```

- `APP_ID`: Discord Developer Portal → **General Information** → Application ID
- `BOT_TOKEN`: Discord Developer Portal → **Bot** → **Reset Token**

## Holdnavne

Et makkerpar kan give sig selv et navn, så doubler ikke bare er "Team 1" og
"Team 2". Et hold ER de to spillere: dit holdnavn hænger på hvem du spiller med,
og de to spillere er de eneste der kan ændre det — det følger af kommandoen, som
kun kan navngive det hold man selv er den ene halvdel af.

| Kommando                                  | Hvad den gør                                     |
| ----------------------------------------- | ------------------------------------------------ |
| `/set-team-name teammate:@X name:Navnet`  | Døber holdet dig + X.                            |
| `/set-team-name teammate:@X`              | Fjerner navnet igen (`name` udeladt).            |
| `/team-name teammate:@X`                  | Viser hvad I to hedder.                          |
| `/team-list`                              | Alle navngivne hold i kanalen.                   |

Navne er **pr. kanal**, ligesom ranglisten. Det samme makkerpar kan hedde noget
forskelligt i to kanaler, og et navn taget i den ene kanal blokerer ikke i den
anden.

Nummeret bliver altid stående foran navnet:

```
The teams are:
Team 1 — Nordic Chaos: @mikkel, @Christian Lund (elo: 983)
Team 2: @Morten, @Lukas (elo: 1017.5)
```

Det er nummeret `/result team_1_score:` og `/bet team:1` peger på, så et hold der
kun stod med sit navn ville efterlade folk uden en reference. Hold uden navn står
som før. Navnet vises i `/play`, `/reroll`, `/play-double`, `/double-accepted`,
`/matches-overview`, `/result`, `/bet` og i væddemålsafregningen.

Mens man skriver `/bet` og `/result`, foreslår botten hvem der står på hvert
hold (Discord autocomplete): `team:` viser fx `Team 1 — Nordic Chaos (Anna & Bo)`,
`match:` viser kampene, og pointfelterne viser holdet med det tastede tal, fx
`Team 1 — Nordic Chaos (Anna & Bo): 7`.
Forslagene skal nå frem inden for 3 sekunder; gør de ikke det, kan man stadig
taste tallet selv.

To hold i samme kanal kan ikke hedde det samme — store og små bogstaver tæller
ikke med. Reglen håndhæves af et unikt indeks på (kanal, navn), ikke af en
læsning inden skrivningen, så to der omdøber samtidig ikke kan slippe forbi
hinanden. Navnet må være 2–40 tegn og må ikke indeholde `@` eller markdown-tegn:
det står midt i en offentlig besked, og skal hverken kunne pinge nogen eller
brække formateringen.

Begge spillere skal være med på ranglisten i kanalen (`/join-ranking`). Navnene
ligger i `Teams`-kollektionen, ét dokument pr. makkerpar pr. kanal; intet dokument
betyder bare "intet navn", så der er ikke noget at migrere.

De tre kommandoer skal registreres i Discord med `command-setup.js` — se
afsnittet ovenfor.

## Fortryd et resultat

Et forkert resultat der endnu ikke er accepteret, afvises med `/reject`. Er det
først accepteret, kan enhver af kampens spillere skrive `/undo-result`. Så rulles
spillerens senest accepterede kamp tilbage:

- Elo, sejre og nederlag trækkes fra igen, og streaks sættes tilbage til hvad de
  var før kampen.
- Væddemålene på kampen trækkes tilbage, og de afregnes igen, når kampen bliver
  accepteret på ny.
- Kampen står igen som startet, så det rigtige resultat kan indberettes med
  `/result`. Der kan stadig ikke væddes på den, og holdene kan ikke blandes om
  med `/reroll`.

`/accept` gemmer på kampen præcis hvad den flyttede, og `/undo-result` trækker netop det
fra. En kamp hvis afregning ikke står på kampen, kan derfor ikke fortrydes.
Der er ingen tidsgrænse, men `/undo-result` afvises når:

- en af spillerne har spillet en anden kamp færdig siden. Stimerne ville ellers
  blive sat tilbage hen over den nyere kamp.
- en af spillerne er i gang med en anden kamp, for kampen bliver aktiv igen.
- kampen hører til en sæson der er afsluttet.

Tilbageføringen og opdateringen af kampen sker i én transaktion, så kampen først
kan accepteres igen, når pointene er trukket tilbage, og et sæsonskifte midt i
en `/undo-result` ikke kan efterlade forkerte point. Om kampen blev afregnet i
blind season, gemmes på kampen, så en `/undo-result` aldrig afslører skjulte point.

## Tilfældige hold

`/random-teams` viser hvor mange gange hvert makkerpar er endt på hold sammen i
`/play`, flest først. Uden `season` tælles alle sæsoner, med `season:2` kun den
ene. Kommandoen står bevidst ikke i `/help`, og svaret er ephemeral.

Kun kampe der blev spillet færdig (`/accept`) tæller, og kun med de hold de endte
med: en `/reroll` overskriver opstillingen, så de hold der blev rullet væk
efterlader intet spor. Kampene har intet sæsonnummer, så en kamp hører til den
sæson der var i gang da den blev oprettet — grænsen er hvornår `/reset-season`
arkiverede sæsonen.

## Holdstatistik

`/team-stats` viser hvordan makkerparrene klarer sig i den igangværende sæson.
Med `season:<nummer>` vises en bestemt sæson, og med `all-seasons:True` alle
sæsoner lagt sammen. Alle afgjorte doubler tæller, også dem fra `/play`:

- **Most picked**: de par der har spillet flest kampe sammen.
- **Best win rate**: højeste sejrsprocent blandt par med mindst 3 kampe.
- **Most Elo won together**: hvor meget Elo parret har vundet i kampe sammen.
  Den gemmes ikke på kampen, men regnes ud igen fra holdenes Elo da kampen startede.
- **Best bettors on doubles**: hvem der har vundet mest Elo på `/bet` i doublerne, netto
  (vundet minus tabt). Udbetalingen regnes ud igen fra holdets Elo-ændring.
- **Biggest rivalries**: de to par der har mødt hinanden flest gange, med stillingen.
- **Best chemistry**: parrets sejrsprocent sammen minus gennemsnittet af de to
  spilleres sejrsprocent med alle makkere. Mindst 3 kampe sammen.

`/team-stats player:@X` viser X's makkere: hvem X har spillet mest med, bedste og
dårligste makker (mindst 3 kampe sammen) og X's nemesis, den modstander X har
tabt flest gange til. Har X bettet på doubler, vises X's bet-resultat også.

Uafgjort tæller som en halv sejr. Under blind season er den igangværende sæson og
`all-seasons` skjult, som `/stats`; afsluttede sæsoner kan stadig ses. Sæsonen
afgrænses på samme måde som i `/random-teams`.

## Månedligt sæsonskifte

I kanalerne i `MONTHLY_RESET_CHANNEL_IDS` (`wrangler.toml`, kommaseparerede
kanal-ID'er) skifter sæsonen af sig selv den 1. i hver måned. Botten gør det
samme som `/reset-season`: ranglisten arkiveres som den sæson der var i gang, og
alle starter forfra på 1000. Bagefter skriver den sæsonens double ranking og
stats i kanalen, også under blind season. Ingen bliver pinget. Det kræver
`DISCORD_BOT_TOKEN` som secret.

Skiftet sker kl. 07:00 dansk tid, sommer som vinter. Kan databasen eller Discord
ikke nås, prøver hver af dagens senere cron-kørsler igen, og en sæson der
allerede er arkiveret bliver ikke arkiveret én gang til. Er ranglisten tom den 1., sker der intet, og der kommer
ingen besked. Har admin selv kørt `/reset-season` den 1., før botten nåede det,
nøjes botten med at skrive den sæsons slutstilling.

`/reset-season` virker stadig i alle kanaler, også midt i en måned.

## Deploy til produktion

```bash
# Sæt produktions-secrets i Cloudflare (gemmes krypteret, ikke i koden)
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put MONGODB_URI
npx wrangler secret put DISCORD_BOT_TOKEN

# Deploy
npx wrangler deploy
```

### Fejlkassen

Går en kommando eller et cron-job galt, gemmer botten fejlen i KV-kassen
`ERROR_LOG`: hvor det skete, hvem der kørte hvad, fejlen med årsagskæde og
stakken. Kassen afhænger ikke af MongoDB, så en fejl i databasen bliver også
skrevet ned. En indførsel forsvinder af sig selv efter 30 dage.

```bash
# Oversigt: én linje pr. fejl med tidspunkt, sted og fejltekst
npx wrangler kv key list --binding ERROR_LOG --remote

# Hele indførslen for én fejl
npx wrangler kv key get "<nøgle fra listen>" --binding ERROR_LOG --remote
```

`where` siger hvor fejlen blev fanget: `command` (en slash-kommando),
`deliver-reply` (svaret kunne ikke leveres til Discord), `roll-history-page`
eller et af cron-jobbene (`cron:wordle`, `cron:rngdle-winner`,
`cron:rngdle-bans`, `cron:season-reset`). De samme fejl står også i Workers Logs.

Kan databasen ikke nås, prøver botten op til tre gange, før kommandoen fejler.
Kom forbindelsen aldrig op, svarer botten "Kunne ikke få forbindelse til
databasen, så intet er gemt"; alle andre fejl får den almindelige fejlbesked.
`mongo-retry` er et forsøg der blev reddet: brugeren fik sit svar, og
indførslen fortæller hvor mange forsøg det tog (`attempts`) og hvor længe de
fejlede varede (`failedMs`). Fejlede alle forsøg, står varighederne på selve
fejlen som `connectAttemptsMs`. `colo` er Cloudflare-datacentret kaldet
landede i; cron-job har ikke noget.

### RNGdle

RNGdle er et terningspil i Discord. Hver spiller får **ét rul om dagen**: botten
trækker et tilfældigt tal mellem 0 og 1.000.000 og giver point (EP) efter, hvor
interessant tallet er. Point lægges sammen over tid til en fælles stilling.

| Kommando                        | Hvad den gør                                                     |
| ------------------------------- | ---------------------------------------------------------------- |
| `/roll`                         | Rul dagens tal. Ét pr. spiller pr. døgn.                         |
| `/roll-ranking`                 | Den samlede EP-stilling for alle spillere.                       |
| `/roll-ranking board:highest`   | De bedste enkeltrul nogensinde.                                  |
| `/roll-ranking board:lowest`    | De dårligste enkeltrul nogensinde — hall of shame.               |
| `/roll-ranking board:daily`     | Dagens felt indtil videre, bedste rul først.                     |
| `/roll-stats`                   | En spillers samlede tal. Uden `player` er det dine egne.         |
| `/roll-history`                 | En spillers rul ét for ét, nyeste først, med percentil.          |

`board:highest` og `board:lowest` rangerer **rul**, ikke spillere, så den
samme spiller kan fylde flere pladser. Begge er sorteret på EP, ikke på
tallets størrelse — små tal som 0, 7 og 69 scorer skyhøjt og havner aldrig på
`board:lowest`.

`/roll-history` viser hele forløbet i stedet for kun toppen og bunden: hver
linje er ét rul med dato, tal, tier, EP og hvor rullet ligger i forhold til
**alle** rul i kanalen — `top 3.0%` for et godt rul, `bottom 12%` for et
dårligt. Percentilen regnes præcis som den på `/roll`: begge sider tælles hver
for sig, rullet tæller sig selv med, og den side rullet hører til er den der
vises. Svaret er ephemeral, ligesom `/roll-stats`, så en historik ikke fylder
kanalen. Historikken vises 15 rul ad gangen med knapper til nyere og ældre rul,
for en Discord-besked kan højst rumme 2000 tegn.

Sæt `RNGDLE_CHANNEL_ID` i `wrangler.toml` til ID'et på den kanal, spillet skal
køre i. RNGdle-kommandoerne virker **kun** der, og de øvrige kommandoer virker
**alle andre steder end** der — Elo-ranglisten scopes på kanal, så de to ting
skal holdes adskilt. Hver dag kl. 16:00 (København) annoncerer botten dagens
tre bedste rul med percentil, de rekorder dagen satte, og den samlede stilling.
Kun podiet og rekordholderne bliver pinget — der er ingen liste over alle dagens
deltagere. Beskeden måles som helhed mod Discords 2000 tegn: bliver den for
lang, skæres stillingen nedefra én række ad gangen, indtil den passer. Det
kræver `DISCORD_BOT_TOKEN` som secret.

Døgnet følger København, ikke UTC. Hvert rul gemmes som ét dokument i
`RngdleRolls`-kollektionen, og stillingen regnes altid ud fra rullene — der er
ingen separat total, der kan komme ud af trit. Et unikt indeks på
(kanal, spiller, dato) er det, der håndhæver ét rul om dagen.

Slår et rul din egen højeste eller laveste EP — eller kanalens — bliver det sagt
i rulbeskeden med det samme. Rekorderne regnes ud fra rullene i kanalen lige før
dit eget, en global rekord fortrænger den personlige, og en tangering tæller
ikke. Bandlystes rul holdes ude, ligesom i stillingen, og det allerførste rul i
kanalen sætter ingen rekord — det ville trivielt være både det højeste og det
laveste.

#### Pointsystemet

Tallet testes mod 230 badges — meme-tal (69, 420, 1337), palindromer, ens cifre,
sekvenser, primtal, potenser, cifresummer og mere. EP er summen af de badges,
tallet rammer. Badges er samlet i 40 **familier**, hvor kun det dyreste optjente
badge i hver familie tæller; ellers ville 777777 score Jackpot, Jackpot Four,
Five, Six og Exact Jackpot oveni hinanden.

Scoringen er en ren funktion af tallet — samme tal giver altid samme EP. Reglerne
ligger i `src/rngdle.js` og er verificeret tal-for-tal mod en uafhængig
implementering af rngdle.com's regler: alle 1.000.001 tal gav samme EP og samme
badges. Resultatet er låst fast med et fingeraftryk:

```bash
npm test
```

Den fejler, hvis en badge-test, en EP-værdi eller en familie ændrer sig. Er
ændringen bevidst, kør `node test/parity.mjs --update` og commit det nye
fingeraftryk sammen med ændringen.

Den samlede EP på ét rul giver en tier, hvor grænserne er percentiler over alle
mulige tal — så 1% af alle rul er mythic, 5% er epic, og så videre:

| Tier     | Total EP    | Andel af alle tal |
| -------- | ----------- | ----------------- |
| 🗑️ trash    | < 2.098     | 1,0 %             |
| ⚪ common   | < 5.761     | 49,0 %            |
| 🟢 uncommon | < 9.644     | 25,0 %            |
| 🔵 rare     | < 23.077    | 15,0 %            |
| 🟣 epic     | < 35.744    | 5,0 %             |
| 🟠 anomaly  | < 164.953   | 4,0 %             |
| 🌟 mythic   | ≥ 164.953   | 1,0 %             |

#### Bandlys en snyder

Sæt `RNGDLE_BANNED_IDS` i `wrangler.toml` til en kommasepareret liste af Discord-bruger-ID'er
(højreklik på brugeren i Discord → **Kopiér bruger-ID**; kræver Udviklertilstand under
Indstillinger → Avanceret). Deploy bagefter med `npx wrangler deploy`.

```toml
RNGDLE_BANNED_IDS = "123456789012345678,987654321098765432"
```

En bandlyst bruger:

- får afvist alle RNGdle-kommandoerne (`/roll`, `/roll-ranking`, `/roll-stats`, `/roll-history`)
- kan ikke slås op af andre: `/roll-stats` og `/roll-history` svarer som var der ingen rul
- tælles ikke med i dagens resultat — hverken på podiet eller i rekorderne
- filtreres ud af den samlede stilling
- får nægtet **Send Messages** i RNGdle-kanalen af botten

Skriveblokeringen kræver at bottens rolle har **Manage Roles** i serveren og ligger **over**
brugerens højeste rolle i rollelisten. Kan botten ikke sætte rettigheden, logges det og resten
af bandlysningen virker stadig; den sættes på næste cron-kørsel efter deploy.

Nu hvor botten selv trækker tallet, er det i praksis ikke længere muligt at snyde med
et resultat — bandlysning er kun et værktøj til at holde nogen ude af spillet.

### Wordle

Wordle-appen poster selv gruppens resultat hver morgen i Wordle-kanalen — én linje pr.
antal forsøg, med kronen på dagens bedste:

```
**Your group is on an 18 day streak!** 🔥 Here are yesterday's results:
👑 2/6: @Tobis @Troels
3/6: @mikkel @Christian Lund @Morten @Peter - pfrank
4/6: @SuNe_dEr_kOdEr
X/6: @Grejbar
```

Botten kigger efter den besked hvert 5. minut om morgenen: 05:00–10:55 om vinteren og
06:00–11:55 om sommeren (København). Så snart en ny dag ligger der, gemmer den dagen og poster dagens point plus
stillingen — typisk få minutter efter Wordle-appen. Kommer beskeden først senere, tages
dagen med næste morgen. Der er ingen kommando spillerne skal huske, og ingen kan
skrive et resultat ind selv: tallene kommer fra Wordle.

| Kommando                | Hvad den gør                                                        |
| ----------------------- | ------------------------------------------------------------------- |
| `/wordle-ranking`       | Den samlede Wordle-rangliste. Med `season:` en tidligere sæsons.     |
| `/wordle-stats`         | En spillers tal og fordeling. Uden `player` er det dine egne.        |
| `/wordle-day`           | Seneste dags resultat med pointændringer.                            |
| `/wordle-seasons`       | Alle sæsoner indtil nu, med vinder og hvilke dage de dækkede.        |
| `/wordle-reset-season`  | Admin: afslutter sæsonen og starter en ny. Alle tilbage på 1000.     |

#### Pointsystemet

Hver dag er en lille turnering: **alle mod alle**, færrest forsøg vinder, og et
`X/6` taber til alle der løste ordet. Alle starter på **1000**.

- Alle bedømmes mod det de stod i, da dagen begyndte — rækkefølgen af par kan
  ikke ændre resultatet.
- De 48 point en dag kan flytte deles ud over modstanderne, så en dag med 8
  spillere ikke flytter fire gange så meget som en dag med 2. Ellers ville
  ranglisten mest måle, hvor mange der var med.
- At slå en højt rangeret spiller giver mere end at slå en lavt rangeret. Det er
  almindelig Elo.
- Er man den eneste der spillede, står pointene stille. Dagen tælles som spillet.
- Snittet af forsøg regnes kun på løste ord; et `X/6` har intet meningsfuldt tal.

#### Sæsoner

`/wordle-reset-season` (kun admin) afslutter den igangværende sæson: den endelige
stilling gemmes som ét dokument i `WordleSeasons`-kollektionen, spillerne slettes
fra `WordlePlayers`, og alle starter forfra på 1000 fra næste dags resultat.
Arkiv og sletning sker i én transaktion. Sæsonerne nummereres fra 1, så den
første nulstilling arkiverer sæson 1 og starter sæson 2. Botten svarer i kanalen
med den endelige stilling. Dagsdokumenterne bliver stående, så en dag kan stadig
aldrig afregnes to gange.

`/wordle-seasons` viser alle sæsoner med vinder og hvilke dage de dækkede, og
`/wordle-ranking season:1` viser en gammel sæsons stilling. Uden `season` er det
altid den igangværende. `/wordle-stats` og `/wordle-day` handler kun om den
igangværende sæson.

Kommandoerne skal registreres i Discord med `command-setup.js` — se afsnittet
ovenfor.

#### Opsætning

Sæt `WORDLE_CHANNEL_ID` i `wrangler.toml` til kanalen hvor Wordle-appen poster
(højreklik på kanalen i Discord → **Kopiér kanal-ID**). Tom værdi slår
Wordle-ranglisten helt fra.

Botten skal kunne **læse beskedhistorik** i kanalen, og **GUILD_MEMBERS**-intenten
skal være slået til på applikationen: Wordle skriver nogle deltagere som ren tekst
(`@Tobis`) i stedet for som en rigtig mention, og de kan kun kobles til en spiller
via serverens medlemsliste. Kan medlemslisten ikke hentes, springes indlæsningen
over og prøves igen næste dag — en halv dag gemmes aldrig.

Vil du se en rigtig besked, som botten ser den, kør `node test/wordle-probe.mjs`.
Den spørger om bot-tokenet, skjuler det mens det tastes, og lægger svaret i
`test/wordle-dump.json` (git-ignoreret).

#### Bandlys en snyder

Tallene kommer fra Wordle, men Wordle kan ikke se om nogen har slået ordet op først. Sæt
`WORDLE_BANNED_IDS` i `wrangler.toml` til en kommasepareret liste af Discord-bruger-ID'er
(højreklik på brugeren i Discord -> **Kopiér bruger-ID**) og deploy med `npx wrangler deploy`.

```toml
WORDLE_BANNED_IDS = "123456789012345678,987654321098765432"
```

En bandlyst bruger:

- tages ud af dagens resultat **før** pointene regnes, så de andre hverken taber point til
  vedkommende eller får point for at slå vedkommende
- filtreres ud af stillingen, dagsannonceringen og `/wordle-day`
- kan ikke slås op: `/wordle-stats` svarer som var der ingen resultater
- står ikke i en arkiveret sæson, og mister kronen i `/wordle-seasons` til den næstbedste
- får afvist alle Wordle-kommandoerne

Modsat RNGdle kan en bandlyst stadig skrive i Wordle-kanalen: det er kun ranglisten,
vedkommende er ude af.

Bandlysningen virker fremad. Point der allerede er flyttet på dage hvor snyderen var med,
bliver stående hos de andre; dagsdokumenterne i `WordleDays` gemmer stadig hele feltet, som
Wordle skrev det. Fjernes et ID fra listen igen, er spilleren tilbage i stillingen med den
rating vedkommende havde da bandlysningen kom.

Peg til sidst din Discord-apps **Interactions Endpoint URL** hen på din deployede Worker-URL.

## Bidrag til projektet

Bidrag er meget velkomne! Sådan gør du:

1. **Fork** dette repository.
2. Lav en branch til din feature: `git checkout -b feature/min-fede-feature`
3. Lav dine ændringer og commit: `git commit -m "Tilføj min fede feature"`
4. Push til din fork: `git push origin feature/min-fede-feature`
5. Åbn en **Pull Request** her på GitHub.

### Retningslinjer

- **Commit aldrig hemmeligheder** (tokens, connection strings). Brug `.dev.vars` lokalt.
- Test dine ændringer lokalt med `npx wrangler dev` før du åbner en PR.
- Hold gerne PR'er små og fokuserede på én ting.
- Har du en idé, men er usikker på implementeringen? Åbn et **Issue** og lad os snakke om det først.

## Licens

ISC
