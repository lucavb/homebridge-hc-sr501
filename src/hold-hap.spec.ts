import { Characteristic, Service } from '@homebridge/hap-nodejs';
import type { API, Logging, PlatformAccessory } from 'homebridge';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SensorAccessoryContext } from './config.ts';

const { gpio } = vi.hoisted(() => ({
    gpio: { level: 0, reads: 0, callback: (_err: Error | null, _value: number): void => {} },
}));
vi.mock('@bratbit/onoff', () => ({
    Gpio: class {
        watch(callback: typeof gpio.callback): void {
            gpio.callback = callback;
        }
        readSync(): number {
            gpio.reads++;
            return gpio.level;
        }
        unexport(): void {}
    },
}));

import { HcSr501Accessory } from './accessory.ts';

function setup(
    invert: boolean,
    level: number,
    holdSeconds = 5,
    cached?: boolean,
): {
    characteristic: Characteristic;
    handler: HcSr501Accessory;
    changes: Array<{ newValue: unknown; reason: string }>;
    accessory: PlatformAccessory<SensorAccessoryContext>;
    api: API;
} {
    gpio.level = level;
    gpio.reads = 0;
    const initialService = new Service.MotionSensor('Probe');
    if (cached !== undefined) {
        initialService.getCharacteristic(Characteristic.MotionDetected).updateValue(cached);
    }
    // Exercise HAP's persistence round-trip for a restored characteristic.
    const service = cached === undefined ? initialService : Service.deserialize(Service.serialize(initialService));
    const characteristic = service.getCharacteristic(Characteristic.MotionDetected);
    const changes: Array<{ newValue: unknown; reason: string }> = [];
    characteristic.on('change', (change) => changes.push(change));
    const information = new Service.AccessoryInformation();
    const accessory = {
        UUID: 'probe',
        context: {},
        getService: (type: unknown) => (type === Service.MotionSensor ? service : information),
    } as unknown as PlatformAccessory<SensorAccessoryContext>;
    const api = { hap: { Service, Characteristic } } as unknown as API;
    const handler = new HcSr501Accessory(
        { error: vi.fn() } as unknown as Logging,
        { name: 'Probe', pin: 17, holdSeconds, invert },
        accessory,
        api,
    );
    return { characteristic, handler, changes, accessory, api };
}

afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
});

describe('motion hold with real HAP characteristic', () => {
    it.each([false, true])(
        'reconciles a standalone stale active sample after a newer inactive GET (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler, changes } = setup(invert, inactive);
            const queuedSample = active;
            expect(await characteristic.handleGetRequest()).toBe(false);
            const reads = gpio.reads;
            gpio.callback(null, queuedSample);
            expect(characteristic.value).toBe(true);
            expect(changes.some((change) => change.newValue === true && change.reason === 'update')).toBe(true);
            expect(gpio.reads).toBe(reads + 1);
            expect(vi.getTimerCount()).toBe(1);
            vi.advanceTimersByTime(4999);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(1);
            expect(characteristic.value).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
            await handler.shutdown();
        },
    );

    it.each([false, true])(
        'reconciles a repeated active sample after live activity ends (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler } = setup(invert, inactive);
            gpio.level = active;
            const before = gpio.reads;
            gpio.callback(null, active);
            expect(gpio.reads).toBe(before + 1);
            expect(characteristic.value).toBe(true);
            expect(vi.getTimerCount()).toBe(0);
            vi.advanceTimersByTime(1000);
            gpio.level = inactive;
            gpio.callback(null, active);
            expect(gpio.reads).toBe(before + 2);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(4999);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(1);
            expect(characteristic.value).toBe(false);
            await handler.shutdown();
        },
    );

    it.each([false, true])('does not poll after an active live reconciliation (invert=%s)', async (invert) => {
        vi.useFakeTimers();
        const active = invert ? 0 : 1;
        const inactive = invert ? 1 : 0;
        const { characteristic, handler } = setup(invert, inactive);
        gpio.level = active;
        const before = gpio.reads;
        gpio.callback(null, active);
        expect(gpio.reads).toBe(before + 1);
        expect(vi.getTimerCount()).toBe(0);
        gpio.level = inactive; // A fall lost after the one-shot read is outside its scope.
        vi.advanceTimersByTime(60000);
        expect(gpio.reads).toBe(before + 1);
        expect(characteristic.value).toBe(true);
        await handler.shutdown();
    });

    it.each([false, true])('preserves failed one-shot retry and its deadline (invert=%s)', async (invert) => {
        vi.useFakeTimers();
        const active = invert ? 0 : 1;
        const inactive = invert ? 1 : 0;
        const { characteristic, handler } = setup(invert, inactive);
        gpio.level = -1;
        const before = gpio.reads;
        gpio.callback(null, active);
        expect(characteristic.value).toBe(true);
        expect(gpio.reads).toBe(before + 1);
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersByTime(29000);
        gpio.callback(null, active);
        expect(gpio.reads).toBe(before + 1);
        gpio.level = inactive;
        vi.advanceTimersByTime(1000);
        expect(gpio.reads).toBe(before + 2);
        expect(characteristic.value).toBe(true);
        vi.advanceTimersByTime(4999);
        expect(characteristic.value).toBe(true);
        vi.advanceTimersByTime(1);
        expect(characteristic.value).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        await handler.shutdown();
    });

    it.each([false, true])('shutdown cancels a failed one-shot retry (invert=%s)', async (invert) => {
        vi.useFakeTimers();
        const active = invert ? 0 : 1;
        const inactive = invert ? 1 : 0;
        const { characteristic, handler } = setup(invert, inactive);
        gpio.level = -1;
        gpio.callback(null, active);
        expect(vi.getTimerCount()).toBe(1);
        const reads = gpio.reads;
        await handler.shutdown();
        gpio.level = inactive;
        gpio.callback(null, active);
        vi.advanceTimersByTime(60000);
        expect(gpio.reads).toBe(reads);
        expect(characteristic.value).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([false, true])('a reentrant newer GET keeps its hold deadline (invert=%s)', async (invert) => {
        vi.useFakeTimers();
        const active = invert ? 0 : 1;
        const inactive = invert ? 1 : 0;
        const { characteristic, handler } = setup(invert, inactive);
        let request: Promise<unknown> | undefined;
        characteristic.on('change', (change) => {
            if (change.newValue === true && !request) {
                request = characteristic.handleGetRequest();
            }
        });
        const before = gpio.reads;
        gpio.callback(null, active);
        expect(await request).toBe(true);
        expect(gpio.reads).toBe(before + 1);
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersByTime(5000);
        expect(characteristic.value).toBe(false);
        await handler.shutdown();
    });

    it.each([false, true])(
        'retains reconciliation when a sampled active callback arrives late (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler } = setup(invert, active);
            // Model the worker: sample an edge now, deliver its callback after GET reads a newer level.
            const queuedSample = active;
            gpio.level = inactive;
            expect(await characteristic.handleGetRequest()).toBe(true);
            vi.advanceTimersByTime(4000);
            gpio.callback(null, queuedSample);
            vi.advanceTimersByTime(1000);
            // The short active sample still receives a full hold; the original timer must run.
            expect(characteristic.value).toBe(true);
            expect(vi.getTimerCount()).toBe(1);
            vi.advanceTimersByTime(5000);
            expect(characteristic.value).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
            await handler.shutdown();
        },
    );

    it.each([false, true])('rejects a retired GET without scheduling work (invert=%s)', async (invert) => {
        vi.useFakeTimers();
        const active = invert ? 0 : 1;
        const inactive = invert ? 1 : 0;
        const { characteristic, handler, changes } = setup(invert, active);
        await handler.shutdown();
        changes.length = 0;
        gpio.level = inactive;
        await expect(characteristic.handleGetRequest()).rejects.toThrow();
        vi.advanceTimersByTime(40000);
        expect(vi.getTimerCount()).toBe(0);
        expect(changes).toEqual([]);
    });

    it.each([false, true])(
        'reconciles through repeated late active callbacks and read failures (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler, changes } = setup(invert, active);
            gpio.level = inactive;
            expect(await characteristic.handleGetRequest()).toBe(true);
            gpio.level = -1;
            const before = gpio.reads;
            for (let i = 0; i < 5; i++) {
                vi.advanceTimersByTime(999);
                gpio.callback(null, active);
            }
            vi.advanceTimersByTime(5);
            expect(gpio.reads).toBe(before + 1);
            expect(vi.getTimerCount()).toBe(1);
            expect(changes.some((change) => change.newValue === false)).toBe(false);
            for (let i = 0; i < 3; i++) {
                vi.advanceTimersByTime(9999);
                gpio.callback(null, active);
            }
            vi.advanceTimersByTime(3);
            expect(gpio.reads).toBe(before + 2);
            expect(vi.getTimerCount()).toBe(1);
            gpio.level = inactive;
            vi.advanceTimersByTime(30000);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(5000);
            expect(characteristic.value).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
            await handler.shutdown();
        },
    );

    it.each([false, true])(
        'preserves a short active worker sample when the live level is inactive (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler, changes } = setup(invert, inactive);
            const queuedSample = active;
            gpio.callback(null, queuedSample);
            expect(characteristic.value).toBe(true);
            expect(changes.some((change) => change.newValue === true && change.reason === 'update')).toBe(true);
            gpio.callback(null, inactive);
            vi.advanceTimersByTime(4999);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(1);
            expect(characteristic.value).toBe(false);
            await handler.shutdown();
        },
    );

    it.each([false, true])(
        'old shutdown and GET do not disturb the replacement handler (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler, accessory, api } = setup(invert, active);
            const oldGet = (characteristic as unknown as { getHandler: () => boolean }).getHandler;
            gpio.level = inactive;
            const replacement = new HcSr501Accessory(
                { error: vi.fn() } as unknown as Logging,
                { name: 'Probe', pin: 17, holdSeconds: 5, invert },
                accessory,
                api,
            );
            await handler.shutdown();
            const reads = gpio.reads;
            expect(() => oldGet()).toThrow();
            expect(gpio.reads).toBe(reads);
            expect(await characteristic.handleGetRequest()).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
            await replacement.shutdown();
        },
    );
    it('reconciles a cached active HAP value when the initial sample is inactive', async () => {
        vi.useFakeTimers();
        const { characteristic, handler, changes } = setup(false, 0, 5, true);
        expect(characteristic.value).toBe(false);
        expect(changes.some((change) => change.newValue === false && change.reason === 'update')).toBe(true);
        await handler.shutdown();
    });

    it.each([false, true])(
        'callback-first and duplicate inactive samples extend one hold (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler } = setup(invert, active);
            gpio.level = inactive;
            gpio.callback(null, inactive);
            vi.advanceTimersByTime(4000);
            gpio.callback(null, inactive);
            expect(await characteristic.handleGetRequest()).toBe(true);
            vi.advanceTimersByTime(1000);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(4000);
            expect(characteristic.value).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
            await handler.shutdown();
        },
    );

    it.each([false, true])(
        'a later inactive callback conservatively restarts the hold after coalesced activity (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler } = setup(invert, active);
            // An older sampled low is delivered after an independent GET has seen high.
            gpio.level = active;
            expect(await characteristic.handleGetRequest()).toBe(true);
            gpio.callback(null, inactive);
            vi.advanceTimersByTime(4000);
            // The worker sampled a high but its debounced callback was coalesced with this low.
            gpio.level = inactive;
            gpio.callback(null, inactive);
            vi.advanceTimersByTime(1000);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(3999);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(1);
            expect(characteristic.value).toBe(false);
            await handler.shutdown();
        },
    );

    it.each([false, true])(
        'publishes an inactive callback after a failed startup read and preserves retry (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const inactive = invert ? 1 : 0;
            const { characteristic, handler, changes } = setup(invert, -1, 5, true);
            expect(characteristic.value).toBe(true);
            gpio.callback(null, inactive);
            expect(characteristic.value).toBe(false);
            expect(changes.some((change) => change.newValue === false && change.reason === 'update')).toBe(true);
            expect(vi.getTimerCount()).toBe(1);
            const reads = gpio.reads;
            vi.advanceTimersByTime(30000);
            expect(gpio.reads).toBe(reads + 1);
            expect(vi.getTimerCount()).toBe(1);
            gpio.level = inactive;
            vi.advanceTimersByTime(30000);
            expect(characteristic.value).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
            await handler.shutdown();
        },
    );

    it.each([false, true])('inactive-only recovery never fabricates an activation (invert=%s)', async (invert) => {
        vi.useFakeTimers();
        const inactive = invert ? 1 : 0;
        const { characteristic, handler, changes } = setup(invert, -1);
        gpio.callback(null, inactive);
        gpio.callback(null, inactive);
        expect(characteristic.value).toBe(false);
        expect(changes.some((change) => change.newValue === true)).toBe(false);
        expect(vi.getTimerCount()).toBe(1);
        await handler.shutdown();
        gpio.callback(null, invert ? 0 : 1);
        vi.advanceTimersByTime(60000);
        expect(characteristic.value).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([false, true])(
        'reconciles a delayed inactive startup callback against a newer active read (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const inactive = invert ? 1 : 0;
            const active = invert ? 0 : 1;
            const { characteristic, handler } = setup(invert, -1, 5, true);
            // The worker sample is older than the current level; retry must still execute.
            gpio.level = active;
            gpio.callback(null, inactive);
            expect(characteristic.value).toBe(false);
            vi.advanceTimersByTime(30000);
            expect(characteristic.value).toBe(true);
            gpio.level = inactive;
            expect(await characteristic.handleGetRequest()).toBe(true);
            gpio.callback(null, inactive);
            vi.advanceTimersByTime(5000);
            expect(characteristic.value).toBe(false);
            await handler.shutdown();
        },
    );

    it.each([false, true])(
        'a newer active GET protects against a delayed inactive callback (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const inactive = invert ? 1 : 0;
            const active = invert ? 0 : 1;
            const { characteristic, handler } = setup(invert, -1, 5, true);
            gpio.level = active;
            expect(await characteristic.handleGetRequest()).toBe(true);
            gpio.callback(null, inactive);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(5000);
            expect(characteristic.value).toBe(true);
            gpio.level = inactive;
            gpio.callback(null, inactive);
            vi.advanceTimersByTime(5000);
            expect(characteristic.value).toBe(false);
            await handler.shutdown();
        },
    );

    it.each([false, true])('disabled hold publishes the inactive callback immediately (invert=%s)', async (invert) => {
        vi.useFakeTimers();
        const inactive = invert ? 1 : 0;
        const { characteristic, handler } = setup(invert, -1, 0, true);
        expect(gpio.reads).toBe(0);
        gpio.callback(null, inactive);
        expect(characteristic.value).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        await handler.shutdown();
    });

    it('recovers a failed startup sample without a subsequent edge', async () => {
        vi.useFakeTimers();
        const { characteristic, handler } = setup(false, -1);
        gpio.level = 1;
        vi.advanceTimersByTime(30000);
        expect(characteristic.value).toBe(true);
        await handler.shutdown();
    });

    it('does not treat an invalid watch sample as motion or crash the callback', async () => {
        vi.useFakeTimers();
        const { characteristic, handler } = setup(false, 0);
        expect(() => gpio.callback(null, -1)).not.toThrow();
        expect(characteristic.value).toBe(false);
        await handler.shutdown();
    });
    it.each([false, true])('reconciles a native read failure without a fabricated push (invert=%s)', async (invert) => {
        vi.useFakeTimers();
        const active = invert ? 0 : 1;
        const inactive = invert ? 1 : 0;
        const { characteristic, handler, changes } = setup(invert, active);
        gpio.level = inactive;
        gpio.callback(null, inactive);
        gpio.level = -1;
        vi.advanceTimersByTime(5000);
        expect(characteristic.value).toBe(true);
        expect(changes.some((change) => change.newValue === false)).toBe(false);
        await expect(characteristic.handleGetRequest()).rejects.toThrow();
        gpio.level = inactive;
        vi.advanceTimersByTime(30000);
        expect(characteristic.value).toBe(false);
        expect(changes.some((change) => change.newValue === false && change.reason === 'update')).toBe(true);
        await handler.shutdown();
    });

    it.each([false, true])(
        'a successful inactive GET recovers an expired hold after a read failure (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler, changes } = setup(invert, active);
            gpio.level = inactive;
            gpio.callback(null, inactive);
            vi.advanceTimersByTime(4000);
            expect(await characteristic.handleGetRequest()).toBe(true);
            gpio.level = -1;
            vi.advanceTimersByTime(1000);
            expect(characteristic.value).toBe(true);
            gpio.level = inactive;
            expect(await characteristic.handleGetRequest()).toBe(false);
            expect(characteristic.value).toBe(false);
            expect(changes.filter((change) => change.newValue === false).map((change) => change.reason)).toEqual([
                'read',
            ]);
            expect(vi.getTimerCount()).toBe(0);
            gpio.level = active;
            gpio.callback(null, active);
            gpio.level = inactive;
            gpio.callback(null, inactive);
            vi.advanceTimersByTime(4999);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(1);
            expect(characteristic.value).toBe(false);
            await handler.shutdown();
        },
    );

    it.each([false, true])(
        'active GET after expiry failure cancels retry and the next fall receives a full hold (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler } = setup(invert, active);
            gpio.level = inactive;
            gpio.callback(null, inactive);
            gpio.level = -1;
            vi.advanceTimersByTime(5000);
            gpio.level = active;
            expect(await characteristic.handleGetRequest()).toBe(true);
            expect(vi.getTimerCount()).toBe(0);
            gpio.level = inactive;
            gpio.callback(null, inactive);
            vi.advanceTimersByTime(4999);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(1);
            expect(characteristic.value).toBe(false);
            await handler.shutdown();
        },
    );

    it('a delayed duplicate after GET-first extends the hold and shutdown cancels it', async () => {
        vi.useFakeTimers();
        const { characteristic, handler } = setup(false, 1);
        gpio.level = 0;
        expect(await characteristic.handleGetRequest()).toBe(true);
        vi.advanceTimersByTime(3000);
        gpio.callback(null, 0);
        vi.advanceTimersByTime(2000);
        expect(characteristic.value).toBe(true);
        await handler.shutdown();
        gpio.callback(null, 0);
        vi.advanceTimersByTime(10000);
        expect(characteristic.value).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('reconciles a failed GET without an edge and holds an observed transition', async () => {
        vi.useFakeTimers();
        const { characteristic, handler } = setup(false, 1);
        gpio.level = -1;
        await expect(characteristic.handleGetRequest()).rejects.toThrow();
        gpio.level = 0;
        vi.advanceTimersByTime(30000);
        expect(characteristic.value).toBe(true);
        vi.advanceTimersByTime(5000);
        expect(characteristic.value).toBe(false);
        await handler.shutdown();
    });

    it('cancels a persistent-failure retry on shutdown', async () => {
        vi.useFakeTimers();
        const { characteristic, handler } = setup(false, 1);
        gpio.level = 0;
        gpio.callback(null, 0);
        gpio.level = -1;
        vi.advanceTimersByTime(35000);
        expect(characteristic.value).toBe(true);
        expect(vi.getTimerCount()).toBe(1);
        await handler.shutdown();
        gpio.level = 0;
        vi.advanceTimersByTime(60000);
        expect(characteristic.value).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('retains active state when an expiry retry sees renewed motion', async () => {
        vi.useFakeTimers();
        const { characteristic, handler } = setup(false, 1);
        gpio.level = 0;
        gpio.callback(null, 0);
        gpio.level = -1;
        vi.advanceTimersByTime(5000);
        gpio.level = 1;
        vi.advanceTimersByTime(30000);
        expect(characteristic.value).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        gpio.level = 0;
        gpio.callback(null, 0);
        vi.advanceTimersByTime(5000);
        expect(characteristic.value).toBe(false);
        await handler.shutdown();
    });

    it('keeps disabled-hold GET and callback behavior immediate', async () => {
        vi.useFakeTimers();
        const { characteristic, handler } = setup(false, 0, 0);
        gpio.level = 1;
        gpio.callback(null, 1);
        gpio.level = 0;
        expect(await characteristic.handleGetRequest()).toBe(false);
        gpio.callback(null, 0);
        expect(characteristic.value).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        await handler.shutdown();
    });

    it.each([false, true])(
        'publishes startup active and holds its later inactive sample (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler, changes } = setup(invert, active);
            expect(characteristic.value).toBe(true);
            expect(changes.some((change) => change.newValue === true && change.reason === 'update')).toBe(true);
            gpio.level = inactive;
            gpio.callback(null, inactive);
            expect(await characteristic.handleGetRequest()).toBe(true);
            vi.advanceTimersByTime(5000);
            expect(characteristic.value).toBe(false);
            await handler.shutdown();
        },
    );

    it.each([false, true])('does not invent a hold from repeated inactive-only samples (invert=%s)', async (invert) => {
        vi.useFakeTimers();
        const inactive = invert ? 1 : 0;
        const { characteristic, handler, changes } = setup(invert, inactive);
        gpio.callback(null, inactive);
        vi.advanceTimersByTime(4000);
        gpio.callback(null, inactive);
        expect(await characteristic.handleGetRequest()).toBe(false);
        expect(characteristic.value).toBe(false);
        expect(changes.some((change) => change.newValue === true)).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        await handler.shutdown();
    });
    it.each([false, true])(
        'does not expose an early clear when GET overtakes the falling callback (invert=%s)',
        async (invert) => {
            vi.useFakeTimers();
            const active = invert ? 0 : 1;
            const inactive = invert ? 1 : 0;
            const { characteristic, handler } = setup(invert, inactive);
            gpio.level = active;
            gpio.callback(null, active);
            gpio.level = inactive;
            expect(await characteristic.handleGetRequest()).toBe(true);
            gpio.callback(null, inactive);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(4999);
            expect(characteristic.value).toBe(true);
            vi.advanceTimersByTime(1);
            expect(characteristic.value).toBe(false);
            await handler.shutdown();
        },
    );
});
