// Test af fejlkassen: hvad der gemmes om en fejl, og at det at gemme aldrig selv
// vælter den kommando der var ved at håndtere fejlen.
//
//   node test/error-log.mjs

import { errorEntry, recordError } from '../src/error-log.js';

const failures = [];

function check(label, actual, expected) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a !== e) failures.push(`${label}\n     forventet ${e}\n     fik       ${a}`);
}

// Konsollen er støj i en test, der fremprovokerer fejl med vilje.
async function quietly(run) {
    const real = console.error;
    console.error = () => {};
    try { return await run(); } finally { console.error = real; }
}

function fakeKv({ failing = false } = {}) {
    const puts = [];
    return {
        puts,
        async put(key, value, options) {
            if (failing) throw new Error('KV is down');
            puts.push({ key, value: JSON.parse(value), options });
        }
    };
}

const at = new Date('2026-11-25T07:30:12.345Z');

// --- Indholdet ---

{
    const error = new TypeError('boom');
    const entry = errorEntry('command', error, { command: 'roll', user: '42', ms: 5003 }, at);

    check('nøglen starter med tidspunktet', entry.key.startsWith('2026-11-25T07:30:12.345Z-'), true);
    check('oversigten bærer sted og fejl', entry.metadata, { where: 'command', error: 'TypeError: boom' });
    check('kommando, bruger og varighed følger med',
        [entry.value.at, entry.value.where, entry.value.command, entry.value.user, entry.value.ms],
        ['2026-11-25T07:30:12.345Z', 'command', 'roll', '42', 5003]);
    check('stakken gemmes', entry.value.stack.includes('TypeError: boom'), true);
}

check('to fejl i samme millisekund får hver sin nøgle',
    errorEntry('command', new Error('a'), {}, at).key === errorEntry('command', new Error('a'), {}, at).key, false);

// En databasefejl: koden, mærkaterne og årsagskæden er det der fortæller hvad
// der gik galt, og en "timed out" forklares af hvad hver server svarede.
{
    const network = new Error('connection timed out');
    network.name = 'MongoNetworkTimeoutError';
    const error = new Error('Server selection timed out after 5000 ms', { cause: network });
    error.name = 'MongoServerSelectionError';
    error.code = 89;
    error.codeName = 'NetworkTimeout';
    error.errorLabels = ['RetryableWriteError'];
    error.reason = { servers: new Map([
        ['shard-00.example.net:27017', { error: network }],
        ['shard-01.example.net:27017', { error: null }]
    ]) };

    const { value } = errorEntry('command', error, {}, at);
    check('kode og mærkater gemmes', [value.code, value.codeName, value.labels], [89, 'NetworkTimeout', ['RetryableWriteError']]);
    check('årsagskæden gemmes', value.causes, ['MongoNetworkTimeoutError: connection timed out']);
    check('kun servere med en fejl nævnes', value.servers,
        ['shard-00.example.net:27017: MongoNetworkTimeoutError: connection timed out']);

    error.connectAttemptsMs = [5003, 5001, 5002];
    check('varigheden af hvert forsøg på at forbinde gemmes',
        errorEntry('command', error, {}, at).value.connectAttemptsMs, [5003, 5001, 5002]);
}

// KV afviser metadata over 1024 bytes, så en lang fejltekst må ikke koste hele
// indførslen. Den fulde tekst står stadig i værdien.
{
    const entry = errorEntry('command', new Error('x'.repeat(5000)), {}, at);
    check('oversigten holder sig under KVs grænse',
        new TextEncoder().encode(JSON.stringify(entry.metadata)).length <= 1024, true);
    check('den fulde fejltekst står i værdien', entry.value.error.length, 'Error: '.length + 5000);
}

check('noget der ikke er en Error kan også gemmes',
    errorEntry('command', 'bare en tekst', {}, at).metadata.error, 'bare en tekst');
check('en manglende fejl vælter ikke indførslen',
    errorEntry('command', undefined, {}, at).metadata.error, 'undefined');

// --- Lagringen ---

{
    const kv = fakeKv();
    await quietly(() => recordError({ ERROR_LOG: kv }, 'cron:wordle', new Error('nope')));
    check('fejlen gemmes én gang', kv.puts.length, 1);
    check('indførslen udløber efter 30 dage', kv.puts[0].options.expirationTtl, 30 * 24 * 60 * 60);
    check('oversigten gemmes som metadata', kv.puts[0].options.metadata, { where: 'cron:wordle', error: 'Error: nope' });
    check('værdien er indførslen', [kv.puts[0].value.where, kv.puts[0].value.error], ['cron:wordle', 'Error: nope']);
}

{
    let threw = false;
    await quietly(() => recordError({ ERROR_LOG: fakeKv({ failing: true }) }, 'command', new Error('nope')))
        .catch(() => { threw = true; });
    check('en kasse der er nede vælter ikke kommandoen', threw, false);
}

{
    let threw = false;
    await quietly(() => recordError({}, 'command', new Error('nope'))).catch(() => { threw = true; });
    check('uden kasse skrives der kun til konsollen', threw, false);
}

if (failures.length) {
    console.error('❌ Fejlkassen opfører sig ikke som forventet:');
    for (const f of failures) console.error('   ' + f);
    process.exit(1);
}

console.log('✅ Fejl gemmes med sted, årsag og stak, og lagringen kan ikke selv vælte en kommando');
