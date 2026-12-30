/**
 * A write that never settles must not hold a device for good (VW-1239). At the limit the device
 * counts as lost, nothing queued behind the write goes out, and the link is closed. A new
 * connection waits until it has closed, so no write can run beside the hung one.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BLE } from '../../../voltra/protocol/constants';
import { connectSetupReply } from '../../../testing/device-replies';
import { VoltraManager } from '../../../sdk/voltra-manager';
import {
  DEFAULT_WRITE_TIMEOUT_MS as LIMIT,
  LINK_CLOSE_TIMEOUT_MS,
  NobleHost,
  type NobleHostConfig,
  __setNobleModuleForTesting,
} from '../node-noble';
import { LinkNotClosed, PeripheralLost } from '../types';

const makeHost = (options: Partial<NobleHostConfig> = {}) =>
  new NobleHost({
    ble: {
      serviceUUID: BLE.SERVICE_UUID,
      notifyCharUUID: BLE.NOTIFY_CHAR_UUID,
      writeCharUUID: BLE.WRITE_CHAR_UUID,
    },
    ...options,
  });

const characteristic = (uuid: string, writeAsync: (data: Uint8Array) => Promise<void>) =>
  Object.assign(new EventEmitter(), {
    uuid,
    properties: [],
    subscribeAsync: async () => {},
    unsubscribeAsync: async () => {},
    writeAsync,
  });

/** One device as noble shows it. Like noble, a write rejects when the link closes under it. */
class FakeDevice extends EventEmitter {
  readonly id = 'unit-1';
  readonly advertisement = { localName: 'VTR-TEST', serviceUuids: [BLE.SERVICE_UUID] };
  state = 'disconnected';
  hangs = false;
  closes = true;
  connects = 0;
  /** First byte of each write handed to noble, in order. */
  sent: number[] = [];
  private open: { resolve: () => void; reject: (e: Error) => void }[] = [];
  private notifyChar = characteristic(BLE.NOTIFY_CHAR_UUID, async () => {});
  private writeChar = characteristic(BLE.WRITE_CHAR_UUID, async (data) => {
    this.sent.push(data[0]);
    if (this.hangs) return new Promise((resolve, reject) => this.open.push({ resolve, reject }));
    const reply = connectSetupReply(new Uint8Array(data));
    if (reply) this.notifyChar.emit('data', Buffer.from(reply), true);
  });

  settleWrites(): void {
    for (const write of this.open.splice(0)) write.resolve();
  }
  async connectAsync(): Promise<void> {
    this.connects += 1;
    this.state = 'connected';
  }
  disconnectAsync(): Promise<void> {
    this.state = 'disconnecting';
    if (this.closes) setTimeout(() => this.close(), 100);
    return new Promise((resolve) => this.once('disconnect', () => resolve()));
  }
  close(): void {
    this.state = 'disconnected';
    for (const write of this.open.splice(0)) write.reject(new Error('Disconnected'));
    this.emit('disconnect', 'closed');
  }
  async discoverSomeServicesAndCharacteristicsAsync() {
    return { services: [], characteristics: [this.notifyChar, this.writeChar] };
  }
}

let device: FakeDevice;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** The outcome of `work` so far: `'pending'`, `'done'`, or the error. */
function follow(work: Promise<unknown>): { outcome: unknown } {
  const seen: { outcome: unknown } = { outcome: 'pending' };
  work.then(
    () => (seen.outcome = 'done'),
    (e: unknown) => (seen.outcome = e)
  );
  return seen;
}

/** Dial the device, then let `count` writes hang on it. */
async function hung(count: number, host = makeHost()) {
  const scan = host.scan({ timeout: 10 });
  await pass(20);
  const [discovery] = await scan;
  const first = await host.dial(discovery);
  device.hangs = true;
  const writes = Array.from({ length: count }, (_, i) =>
    follow(first.write(new Uint8Array([i + 1])))
  );
  await pass(0);
  expect(device.sent).toEqual([1]);
  const close = vi.spyOn(device, 'disconnectAsync');
  return { first, writes, close, again: () => host.dial(discovery) };
}

beforeEach(() => {
  vi.useFakeTimers();
  device = new FakeDevice();
  const noble = {
    state: 'poweredOn',
    waitForPoweredOnAsync: async () => {},
    startScanningAsync: async () => {},
    stopScanningAsync: async () => {},
    async *discoverAsync() {
      yield device;
    },
  };
  __setNobleModuleForTesting({ withBindings: () => noble as never });
});

afterEach(() => {
  __setNobleModuleForTesting(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a write that hangs', () => {
  it('rejects at the limit with everything behind it, and none of that goes out', async () => {
    const { first, writes } = await hung(3);
    await pass(LIMIT - 1);
    expect(writes.map((w) => w.outcome)).toEqual(['pending', 'pending', 'pending']);
    expect(first.status).toBe('connected');
    await pass(1);
    for (const { outcome } of writes) expect(outcome).toBeInstanceOf(PeripheralLost);
    expect(first.status).toBe('lost');
    device.settleWrites();
    await pass(60_000);
    expect(first.status).toBe('lost');
    expect(device.sent).toEqual([1]);
  });

  it('closes the link itself, once', async () => {
    const { first, close } = await hung(1);
    await pass(LIMIT + 100);
    expect(device.state).toBe('disconnected');
    await first.disconnect();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('counts each write from when it goes out, not from when it was queued', async () => {
    const { first, writes } = await hung(3);
    for (let i = 0; i < 3; i += 1) {
      await pass(LIMIT - 1000);
      device.settleWrites();
    }
    await pass(60_000);
    expect(writes.map((w) => w.outcome)).toEqual(['done', 'done', 'done']);
    expect(first.status).toBe('connected');
  });

  it('takes the limit from the host', async () => {
    const { writes } = await hung(1, makeHost({ writeTimeoutMs: 500 }));
    await pass(500);
    expect(writes[0].outcome).toBeInstanceOf(PeripheralLost);
  });

  it.each([0, -1, Infinity, NaN])('refuses a limit of %s', (writeTimeoutMs) => {
    expect(() => makeHost({ writeTimeoutMs })).toThrow(RangeError);
  });

  it('does not undo a disconnect that is under way', async () => {
    const { first, writes, close } = await hung(1);
    device.closes = false;
    follow(first.disconnect());
    await pass(LIMIT);
    expect(writes[0].outcome).toBeInstanceOf(PeripheralLost);
    expect(first.status).toBe('disconnecting');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('shares one close between two disconnects', async () => {
    const { first, close } = await hung(1);
    const calls = [follow(first.disconnect()), follow(first.disconnect())];
    await pass(100);
    expect(calls.map((c) => c.outcome)).toEqual(['done', 'done']);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('a new connection after a hung write', () => {
  async function gaveUp(host = makeHost()) {
    device.closes = false;
    const { again } = await hung(1, host);
    await pass(LIMIT);
    device.hangs = false;
    return again;
  }

  it('waits until the old link has closed, and then writes', async () => {
    const dial = (await gaveUp())();
    await pass(LINK_CLOSE_TIMEOUT_MS - 1);
    expect(device.connects).toBe(1);
    device.close();
    await (await dial).write(new Uint8Array([9]));
    expect(device.connects).toBe(2);
    expect(device.sent).toEqual([1, 9]);
  });

  it('is refused when the link does not close in time, and says what to do', async () => {
    const again = await gaveUp();
    const seen = follow(again());
    await pass(LINK_CLOSE_TIMEOUT_MS);
    expect(seen.outcome).toBeInstanceOf(LinkNotClosed);
    expect(String(seen.outcome)).toContain('off and on');
    expect(device.connects).toBe(1);
    device.close();
    await pass(0);
    expect((await again()).status).toBe('connected');
  });

  it('waits in the same way when the device was disconnected before the limit', async () => {
    device.closes = false;
    const { first, again } = await hung(1);
    follow(first.disconnect());
    const seen = follow(again());
    await pass(LINK_CLOSE_TIMEOUT_MS);
    expect(seen.outcome).toBeInstanceOf(LinkNotClosed);
    expect(device.connects).toBe(1);
  });

  it('is not made when the host is disposed while it waits', async () => {
    const host = makeHost();
    const seen = follow((await gaveUp(host))());
    await host.dispose();
    device.close();
    await pass(0);
    expect(seen.outcome).toBeInstanceOf(Error);
    expect(device.connects).toBe(1);
  });
});

it('the client reports the loss once, with a reason, and no longer knows the motor state', async () => {
  const manager = new VoltraManager({ host: makeHost() });
  const scan = manager.scan({ timeout: 10 });
  await pass(20);
  const connecting = manager.connect((await scan)[0]);
  await pass(5000);
  const client = await connecting;
  expect(client.motorState).not.toBe('unknown');
  const events: string[] = [];
  client.onConnectionLossEvent((event) => events.push(event.payload.reason));
  manager.subscribe((event) => events.push(event.type));
  device.hangs = true;
  const calls = [follow(client.unloadDevice()), follow(client.setWeight(20))];
  await pass(LIMIT);

  for (const { outcome } of calls) expect(outcome).toBeInstanceOf(Error);
  expect(events).toEqual(['gatt_disconnect', 'deviceDisconnected']);
  expect(client.isConnected).toBe(false);
  expect(client.motorState).toBe('unknown');
  manager.dispose();
});
