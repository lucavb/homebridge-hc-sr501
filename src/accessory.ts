import { Gpio } from '@bratbit/onoff';
import type { API, Logging, PlatformAccessory, Service } from 'homebridge';

import { type SensorAccessoryContext, type SensorConfig, sensorRuntimeConfigEqual } from './config.ts';

const MODEL_NAME = 'HC-SR501';
const RETRY_MS = 30000;

export class HcSr501Accessory {
    private config: SensorConfig;

    private readonly gpio: Gpio;

    private readonly motionSensorService: Service;

    private holdTimer?: ReturnType<typeof setTimeout>;

    private observedMotion?: boolean;

    private holding = false;

    private holdExpired = false;

    private stopped = false;

    constructor(
        private readonly log: Logging,
        config: SensorConfig,
        private readonly accessory: PlatformAccessory<SensorAccessoryContext>,
        private readonly api: API,
    ) {
        this.config = config;

        this.gpio = new Gpio(config.pin, 'in', 'both');

        this.configureInformationService();

        const motionSensorService =
            this.accessory.getService(this.api.hap.Service.MotionSensor) ??
            this.accessory.addService(this.api.hap.Service.MotionSensor, config.name);

        this.motionSensorService = motionSensorService;
        this.applyServiceName();

        this.accessory.context.sensor = config;

        motionSensorService
            .getCharacteristic(this.api.hap.Characteristic.MotionDetected)
            .onGet(() => this.getMotionDetected());

        this.gpio.watch((err: Error | null | undefined, value: 0 | 1) => {
            if (this.stopped) {
                return;
            }
            if (err) {
                this.log.error(`GPIO watch error for ${config.name}: ${err.message}`);
                return;
            }

            try {
                const motion = this.toMotionDetected(value);
                if (motion && this.holdTimer !== undefined && (this.config.holdSeconds ?? 0) > 0) {
                    // A worker sample may predate a GET or a failed read. Publish the
                    // event, but keep the independent reconciliation on its deadline.
                    this.observedMotion = true;
                    this.motionSensorService
                        .getCharacteristic(this.api.hap.Characteristic.MotionDetected)
                        .updateValue(true);
                } else if (!motion && this.observedMotion === undefined && (this.config.holdSeconds ?? 0) > 0) {
                    // A valid first inactive sample corrects a possibly restored HAP value,
                    // but it may be delayed: retain any pending live-read retry.
                    this.observedMotion = false;
                    this.motionSensorService
                        .getCharacteristic(this.api.hap.Characteristic.MotionDetected)
                        .updateValue(false);
                } else {
                    this.handleMotion(motion);
                    if (motion && (this.config.holdSeconds ?? 0) > 0 && this.holdTimer === undefined) {
                        // Preserve the sampled pulse, then check the current level once.
                        // A synchronous HAP listener may have started a hold or retry.
                        this.reconcile();
                    }
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.log.error(`GPIO watch error for ${config.name}: ${message}`);
                if ((this.config.holdSeconds ?? 0) > 0 && this.holdTimer === undefined) {
                    this.holdTimer = setTimeout(() => this.reconcile(), RETRY_MS);
                }
            }
        });
        if ((this.config.holdSeconds ?? 0) > 0) {
            this.reconcile();
        }
    }

    hasSameRuntimeConfig(other: SensorConfig): boolean {
        return sensorRuntimeConfigEqual(this.config, other);
    }

    updateMetadata(config: SensorConfig): void {
        this.config = config;
        this.accessory.context.sensor = config;
        this.configureInformationService();
        this.applyServiceName();
    }

    async shutdown(): Promise<void> {
        this.stopped = true;
        clearTimeout(this.holdTimer);
        this.holdTimer = undefined;
        this.holding = false;
        this.holdExpired = false;
        this.gpio.unexport();
    }

    private handleMotion(motion: boolean): void {
        const previous = this.observedMotion;
        this.observedMotion = motion;
        const holdSeconds = this.config.holdSeconds ?? 0;
        // A duplicate inactive callback can hide a coalesced active edge. Extend an
        // existing hold, but do not invent motion from inactive-only samples.
        if (holdSeconds > 0 && !motion && previous !== true && !this.holding) {
            return;
        }
        clearTimeout(this.holdTimer);
        this.holdTimer = undefined;
        this.holding = false;
        this.holdExpired = false;
        const characteristic = this.motionSensorService.getCharacteristic(this.api.hap.Characteristic.MotionDetected);
        if (!motion && holdSeconds > 0) {
            this.holding = true;
            this.holdTimer = setTimeout(() => {
                this.holdExpired = true;
                this.reconcile();
            }, holdSeconds * 1000);
        } else {
            characteristic.updateValue(motion);
        }
    }

    private reconcile(): void {
        if (this.stopped) {
            return;
        }
        this.holdTimer = undefined;
        try {
            const motion = this.toMotionDetected(this.gpio.readSync());
            if (!motion && this.observedMotion === true) {
                this.handleMotion(false);
                return;
            }
            this.observedMotion = motion;
            this.holding = false;
            this.holdExpired = false;
            this.motionSensorService.getCharacteristic(this.api.hap.Characteristic.MotionDetected).updateValue(motion);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log.error(`Failed to read GPIO ${this.config.pin} for ${this.config.name}: ${message}`);
            this.holdTimer = setTimeout(() => this.reconcile(), RETRY_MS);
        }
    }

    private applyServiceName(): void {
        this.motionSensorService.setCharacteristic(this.api.hap.Characteristic.Name, this.config.name);
    }

    private configureInformationService(): void {
        this.accessory
            .getService(this.api.hap.Service.AccessoryInformation)
            ?.setCharacteristic(this.api.hap.Characteristic.Manufacturer, 'PIR Manufacturer')
            .setCharacteristic(this.api.hap.Characteristic.Model, this.config.model ?? MODEL_NAME)
            .setCharacteristic(this.api.hap.Characteristic.SerialNumber, this.config.serial ?? this.accessory.UUID);
    }

    private toMotionDetected(value: number): boolean {
        if (value !== 0 && value !== 1) {
            throw new Error(`Invalid GPIO value: ${value}`);
        }
        const motion = value === 1;
        return this.config.invert ? !motion : motion;
    }

    private getMotionDetected(): boolean {
        if (this.stopped) {
            throw new Error('Sensor has shut down');
        }
        try {
            const motion = this.toMotionDetected(this.gpio.readSync());
            if ((this.config.holdSeconds ?? 0) > 0 && motion !== this.observedMotion) {
                this.handleMotion(motion);
            } else if (!motion && this.holding && this.holdExpired) {
                clearTimeout(this.holdTimer);
                this.holdTimer = undefined;
                this.holding = false;
                this.holdExpired = false;
            }
            return motion || this.holding;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log.error(`Failed to read GPIO ${this.config.pin} for ${this.config.name}: ${message}`);
            if ((this.config.holdSeconds ?? 0) > 0 && this.holdTimer === undefined && !this.stopped) {
                this.holdTimer = setTimeout(() => this.reconcile(), RETRY_MS);
            }
            throw error;
        }
    }
}
