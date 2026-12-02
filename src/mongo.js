import { MongoClient, MongoNetworkError, MongoServerSelectionError } from "mongodb";
import { recordError } from "./error-log.js";

// Uden en grænse venter driveren 30 sekunder på en database der ikke svarer.
// Kvitteringen til Discord er allerede sendt på det tidspunkt, så brugeren ville
// stå med en "tænker"-boble der aldrig bliver til noget. Fejler vi hurtigt,
// fanger catch'en i replyToCommand det og skriver en rigtig fejlbesked.
export const MONGO_TIMEOUTS = { serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000 };

// Cloudflare afbryder waitUntil 30 sekunder efter svaret til Discord. Tre forsøg
// à 5 sekunder levner tid til selve opslagene og til at levere svaret.
const CONNECT_ATTEMPTS = 3;

// Kun en database der ikke kan nås er værd at prøve igen. Et forkert kodeord
// eller en fejl i en forespørgsel bliver ikke rigtig af at blive gentaget.
function isUnreachable(error) {
    return error instanceof MongoServerSelectionError || error instanceof MongoNetworkError;
}

// Sandt for en fejl fra connectMongo: forbindelsen kom aldrig op, så kalderen
// har ikke skrevet noget i databasen.
export function neverConnected(error) {
    return Array.isArray(error?.connectAttemptsMs);
}

// Giver en forbundet klient, som kalderen selv lukker. Hvert forsøg får sin egen
// klient: en klient der har opgivet at forbinde, bærer rundt på sin fejlede
// topologi.
//
// `colo` er Cloudflare-datacentret kaldet landede i. Det følger med i loggen,
// fordi vejen til databasen er forskellig fra datacenter til datacenter.
export async function connectMongo(env, {
    colo,
    attempts = CONNECT_ATTEMPTS,
    createClient = () => new MongoClient(env.MONGODB_URI, MONGO_TIMEOUTS)
} = {}) {
    const failed = [];
    for (;;) {
        const client = createClient();
        const started = Date.now();
        try {
            await client.connect();
        } catch (error) {
            failed.push({ error, ms: Date.now() - started });
            await client.close().catch(() => {});
            if (!isUnreachable(error) || failed.length >= attempts) {
                // Kalderen gemmer fejlen sammen med sin egen sammenhæng (kommando,
                // bruger), så forsøgene rejser med på selve fejlen.
                if (error instanceof Error) error.connectAttemptsMs = failed.map(f => f.ms);
                throw error;
            }
            console.warn(`MongoDB svarede ikke i forsøg ${failed.length} (${failed.at(-1).ms} ms), prøver igen:`, error);
            continue;
        }

        const connectMs = Date.now() - started;
        console.log(`MongoDB forbundet efter ${connectMs} ms i forsøg ${failed.length + 1} (colo ${colo ?? "ukendt"})`);
        // Et forsøg der blev reddet, når aldrig frem til kalderens catch. Gemt
        // her kan det ses i fejlkassen, hvor tit databasen er væk et øjeblik.
        if (failed.length) {
            await recordError(env, "mongo-retry", failed[0].error, {
                colo, attempts: failed.length + 1, failedMs: failed.map(f => f.ms), connectMs
            });
        }
        return client;
    }
}
