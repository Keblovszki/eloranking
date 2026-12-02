// Test af forbindelsen til databasen: en database der ikke kan nås, prøves igen
// med en frisk klient, alt andet fejler med det samme, og fejlkassen får at vide
// hvad der skete undervejs.
//
//   node test/mongo.mjs

import { MongoNetworkTimeoutError, MongoServerError } from 'mongodb';
import { connectMongo, neverConnected } from '../src/mongo.js';

const failures = [];

function check(label, actual, expected) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a !== e) failures.push(`${label}\n     forventet ${e}\n     fik       ${a}`);
}

// Konsollen er støj i en test, der fremprovokerer fejl med vilje.
async function quietly(run) {
    const real = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = () => {};
    try { return await run(); } finally { Object.assign(console, real); }
}

const unreachable = () => new MongoNetworkTimeoutError("Socket 'secureConnect' timed out after 5000ms");

// Hver klient får sit eget udfald: en fejl at kaste i connect(), eller null for
// at forbinde.
function fakeClients(outcomes, { closeThrows = false } = {}) {
    const clients = [];
    return {
        clients,
        createClient() {
            const outcome = outcomes[clients.length];
            const client = {
                closed: false,
                async connect() { if (outcome) throw outcome; },
                async close() {
                    client.closed = true;
                    if (closeThrows) throw new Error('close failed');
                }
            };
            clients.push(client);
            return client;
        }
    };
}

function fakeEnv() {
    const puts = [];
    return {
        puts,
        ERROR_LOG: { async put(key, value, options) { puts.push({ value: JSON.parse(value), options }); } }
    };
}

async function connect(env, factory, options = {}) {
    try {
        return { client: await quietly(() => connectMongo(env, { createClient: factory.createClient, ...options })) };
    } catch (error) {
        return { error };
    }
}

{
    const env = fakeEnv(), factory = fakeClients([null]);
    const { client } = await connect(env, factory);
    check('en database der svarer, koster én klient', factory.clients.length, 1);
    check('kalderen får den forbundne klient, stadig åben', [client === factory.clients[0], client.closed], [true, false]);
    check('et forsøg uden fejl efterlader intet i fejlkassen', env.puts.length, 0);
}

{
    const env = fakeEnv(), factory = fakeClients([unreachable(), null]);
    const { client } = await connect(env, factory, { colo: 'CPH' });
    check('en database der ikke kan nås, prøves igen med en frisk klient',
        [factory.clients.length, client === factory.clients[1]], [2, true]);
    check('den opgivne klient lukkes, den forbundne ikke', factory.clients.map(c => c.closed), [true, false]);
    check('et reddet forsøg gemmes i fejlkassen', env.puts.map(p => p.options.metadata.where), ['mongo-retry']);

    const { value } = env.puts[0];
    check('med datacenter og antal forsøg', [value.colo, value.attempts, value.failedMs.length], ['CPH', 2, 1]);
    check('og med fejlen fra det første forsøg', value.error.startsWith('MongoNetworkTimeoutError:'), true);
}

{
    const env = fakeEnv(), last = unreachable();
    const factory = fakeClients([unreachable(), unreachable(), last, null]);
    const { error } = await connect(env, factory);
    check('efter tre forsøg gives der op', factory.clients.length, 3);
    check('med fejlen fra det sidste forsøg', error === last, true);
    check('alle opgivne klienter lukkes', factory.clients.map(c => c.closed), [true, true, true]);
    check('fejlen bærer varigheden af hvert forsøg', error.connectAttemptsMs.length, 3);
    check('at gemme den endelige fejl er kalderens sag', env.puts.length, 0);
    check('fejlen kan kendes som en forbindelse der aldrig kom op', neverConnected(error), true);
}

{
    check('en fejl midt i en kommando er ikke en manglende forbindelse',
        [neverConnected(unreachable()), neverConnected(new Error('boom')), neverConnected(undefined)], [false, false, false]);
}

{
    const env = fakeEnv(), factory = fakeClients([unreachable(), null]);
    const { error } = await connect(env, factory, { attempts: 1 });
    check('antallet af forsøg kan sættes ned', [factory.clients.length, error instanceof MongoNetworkTimeoutError], [1, true]);
}

{
    const env = fakeEnv(), denied = new MongoServerError({ message: 'bad auth', code: 18 });
    const factory = fakeClients([denied, null]);
    const { error } = await connect(env, factory);
    check('en database der svarer nej, prøves ikke igen', [factory.clients.length, error === denied], [1, true]);
    check('klienten lukkes alligevel', factory.clients[0].closed, true);
    check('heller ikke dér kom forbindelsen op', neverConnected(error), true);
}

{
    const env = fakeEnv(), factory = fakeClients([unreachable(), null], { closeThrows: true });
    const { client } = await connect(env, factory);
    check('en klient der ikke kan lukkes, står ikke i vejen for næste forsøg', client === factory.clients[1], true);
}

if (failures.length) {
    console.error('❌ Forbindelsen til databasen opfører sig ikke som forventet:');
    for (const f of failures) console.error('   ' + f);
    process.exit(1);
}

console.log('✅ En database der ikke kan nås, prøves igen op til tre gange, og fejlkassen får besked');
