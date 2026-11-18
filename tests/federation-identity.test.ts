import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identityMatches, runtimeIdentity, validRuntimeIdentity, RUNTIME_PROTOCOL, type RuntimeIdentityV1 } from '../src/runner/identity.ts';
import { FEDERATION_PROTOCOL, encodeDataFrame, parseDataFrame, parseFrame } from '../src/runner/protocol.ts';

function identity(overrides: Partial<RuntimeIdentityV1> = {}): RuntimeIdentityV1 {
    return { upstreamVersion: '0.2.2-rc.1', capabilities: { historySource: 1, mountedChat: 1 }, protocol: RUNTIME_PROTOCOL, ...overrides };
}

test('runtime identity reports minimal protocol and version compatibility without bundle SHA256 lockouts', () => {
    const value = runtimeIdentity({ dshVersion: '0.2.2-rc.1' });
    assert.equal(value.protocol, 2);
    assert.equal(value.upstreamVersion, '0.2.2-rc.1');
    assert.deepEqual(value.capabilities, {});
    assert.equal(FEDERATION_PROTOCOL, RUNTIME_PROTOCOL, 'the federation frames and the identity share one protocol revision');
});

test('identity matching checks protocol, DSH version, and declared capabilities only', () => {
    const base = identity();
    assert.equal(identityMatches(base, identity()), true);
    assert.equal(identityMatches(base, identity({ upstreamVersion: '0.3.0' })), false);
    assert.equal(identityMatches(base, identity({ capabilities: { historySource: 1 } })), false);
    assert.equal(identityMatches(base, identity({ capabilities: { historySource: 2 } })), false);
    assert.equal(identityMatches(base, identity({ protocol: 1 as never })), false);
    assert.equal(identityMatches(base, undefined), false);
});

test('identity parser accepts clean and legacy rolling-upgrade shapes while rejecting invalid protocols', () => {
    assert.equal(validRuntimeIdentity(identity()), true);
    assert.equal(validRuntimeIdentity({ ...identity(), patchSetSha256: 'ignored-legacy-field' }), true);
    assert.equal(validRuntimeIdentity(identity({ protocol: 1 as never })), false);
    assert.equal(validRuntimeIdentity({ protocol: 2, capabilities: {} }), false);
    assert.equal(validRuntimeIdentity({ ...identity(), capabilities: { historySource: 1.5 } }), false);
    assert.equal(validRuntimeIdentity({ ...identity(), capabilities: { 'Bad Key': 1 } }), false);
});

test('hello/welcome JSON frames and binary data frames round-trip without Base64 encoding', () => {
    const value = identity();
    const hello = parseFrame(JSON.stringify({ type: 'hello', protocol: 2, machineId: 'machine-a', name: 'Machine A',
        dshVersion: '0.2.2-rc.1', generation: 'gen-1', identity: value }));
    assert.equal(hello.type, 'hello');
    const welcome = parseFrame(JSON.stringify({ type: 'welcome', protocol: 2, identity: value }));
    assert.equal(welcome.type, 'welcome');
    const rawPayload = Buffer.from([0, 255, 128, 42, 99]);
    const binaryWire = encodeDataFrame({ type: 'data', id: 'chan-1', lane: 'response', ticket: 't-1', data: rawPayload, binary: true });
    const decoded = parseDataFrame(binaryWire);
    assert.equal(decoded.id, 'chan-1');
    assert.equal(decoded.lane, 'response');
    assert.equal(decoded.ticket, 't-1');
    assert.equal(decoded.binary, true);
    assert.deepEqual(decoded.data, rawPayload);
    assert.throws(() => parseFrame(JSON.stringify({ type: 'data', id: 'chan-1', lane: 'response', ticket: 't-1', data: 'YWJj' })), /Invalid federation frame/);
    assert.throws(() => parseFrame(JSON.stringify({ type: 'hello', protocol: 1, machineId: 'machine-a', name: 'Machine A',
        dshVersion: '0.2.2-rc.1', generation: 'gen-1', identity: value })), /Invalid federation frame/);
});
