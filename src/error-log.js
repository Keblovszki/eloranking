// Fejl gemmes i en KV-kasse (ERROR_LOG) ved siden af Workers Logs. Kassen kan
// læses fra en terminal med wrangler, og den afhænger ikke af MongoDB, så en
// fejl i databasen kan stadig skrives ned:
//
//   npx wrangler kv key list --binding ERROR_LOG --remote
//   npx wrangler kv key get "<nøgle>" --binding ERROR_LOG --remote

const ERROR_TTL_SECONDS = 30 * 24 * 60 * 60;
// KV tillader højst 1024 bytes metadata pr. nøgle.
const SUMMARY_LIMIT = 200;
const STACK_LIMIT = 4000;
const CAUSE_DEPTH = 3;

function describe(error) {
    if (!(error instanceof Error)) return String(error);
    return `${error.name}: ${error.message}`;
}

// MongoServerSelectionError siger kun "timed out". Hvorfor hver server blev
// valgt fra, står i topologibeskrivelsen i `reason`.
function serverErrors(error) {
    const servers = error?.reason?.servers;
    if (!(servers instanceof Map)) return undefined;
    const lines = [...servers]
        .filter(([, server]) => server?.error)
        .map(([address, server]) => `${address}: ${describe(server.error)}`);
    return lines.length ? lines : undefined;
}

// Nøglen starter med tidspunktet, så `kv key list` står i tidsrækkefølge.
// Metadata følger med i listen: en oversigt koster ét kald, og kun de fejl
// man vil se stakken på, skal hentes enkeltvis.
export function errorEntry(where, error, details = {}, now = new Date()) {
    const causes = [];
    for (let c = error?.cause; c && causes.length < CAUSE_DEPTH; c = c.cause) causes.push(describe(c));

    const summary = describe(error).slice(0, SUMMARY_LIMIT);
    return {
        key: `${now.toISOString()}-${crypto.randomUUID().slice(0, 8)}`,
        metadata: { where, error: summary },
        value: {
            at: now.toISOString(),
            where,
            ...details,
            error: describe(error),
            code: error?.code,
            codeName: error?.codeName,
            labels: error?.errorLabels?.length ? [...error.errorLabels] : undefined,
            causes: causes.length ? causes : undefined,
            servers: serverErrors(error),
            // Sat af connectMongo: hvor længe hvert forsøg på at forbinde tog.
            connectAttemptsMs: error?.connectAttemptsMs,
            stack: typeof error?.stack === "string" ? error.stack.slice(0, STACK_LIMIT) : undefined
        }
    };
}

// Kaster aldrig: stedet der kalder er allerede i gang med at håndtere en fejl.
// Uden ERROR_LOG-binding (lokalt, i tests) skrives der kun til konsollen.
export async function recordError(env, where, error, details) {
    console.error(`En fejl opstod i botten (${where}${details ? `, ${JSON.stringify(details)}` : ""}):`, error);
    if (!env?.ERROR_LOG) return;
    try {
        const { key, metadata, value } = errorEntry(where, error, details);
        await env.ERROR_LOG.put(key, JSON.stringify(value), { expirationTtl: ERROR_TTL_SECONDS, metadata });
    } catch (err) {
        console.error("Kunne ikke gemme fejlen i ERROR_LOG:", err);
    }
}
