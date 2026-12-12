# homebridge-hc-sr501

Homebridge plugin for PIR motion sensors like the HC-SR501 connected to a Raspberry Pi GPIO pin. It works with basically any motion sensor that raises a GPIO pin when motion is detected.

The plugin reads the GPIO pin via [libgpiod](https://libgpiod.docs.kernel.org/), so it works on modern kernels and the Raspberry Pi 5 where the legacy sysfs interface is no longer available.

## Installation

The plugin needs the libgpiod development headers to build its native GPIO binding:

```bash
sudo apt install build-essential libgpiod-dev
```

Then install the plugin:

```bash
sudo npm install -g homebridge-hc-sr501
```

## Configuration

Add the platform to your Homebridge `config.json`:

```json
"platforms": [
    {
        "platform": "HcSr501Platform",
        "name": "Motion Sensors",
        "sensors": [
            {
                "name": "Hallway",
                "pin": 24
            }
        ]
    }
]
```

### Options

| Key      | Required | Description                                                 |
| -------- | -------- | ----------------------------------------------------------- |
| platform | Yes      | Must be `HcSr501Platform`                                   |
| name     | Yes      | The name of the platform. This is only shown in Homebridge. |
| sensors  | Yes      | A list of motion sensors connected to GPIO pins             |

Each sensor supports the following options:

| Key         | Required | Description                                                                                        |
| ----------- | -------- | -------------------------------------------------------------------------------------------------- |
| name        | Yes      | The name of this sensor. This will appear in your HomeKit app.                                     |
| pin         | Yes      | The GPIO pin (BCM numbering) the motion sensor is connected to.                                    |
| model       | No       | Overrides the model shown in the HomeKit accessory information.                                    |
| serial      | No       | Overrides the serial number shown in the HomeKit accessory information.                            |
| invert      | No       | Set to `true` if your sensor outputs `LOW` on motion. Defaults to `false`.                         |
| holdSeconds | No       | Whole seconds to hold motion after the input becomes inactive (0–86400). Defaults to 0 (disabled). |

The hold starts when an observed active input becomes inactive and is restarted after renewed motion. An inactive callback during a hold also restarts it conservatively: the GPIO library may have coalesced an intervening active event. This can extend the hold even if the input did not change. With a nonzero hold, the plugin samples and reports the input at startup; inactive-only samples do not create motion. An active callback without a pending hold or retry is published, then the current input is sampled once; if inactive, a full hold starts. A pending hold or retry keeps its deadline. This one-shot check is not continuous polling and cannot recover a fall missed after it reads active. The library does not provide edge timestamps, so delayed or missed callbacks and pulses it does not deliver cannot always be reconstructed; in particular, a hold may expire before a delayed callback is delivered. The hold is in memory and does not survive a Homebridge restart. It extends reported motion; it does not filter false triggers from the sensor.

If a GPIO read fails, the plugin does not invent a state. A pending hold or startup sample is retried every 30 seconds until a read succeeds or the accessory is stopped; GET requests report the read error in the meantime. If startup has not yielded a valid reading, a first inactive callback clears a cached active value without starting a hold, while the retry remains scheduled. A callback may be a delayed sample rather than the current input, so the later read can correct it. After an expired hold's read fails, a successful inactive GET clears the hold without waiting for the next retry.

### Migrating from v1.x

The plugin changed from a single accessory to a platform, so multiple sensors are now supported. Update your configuration:

```diff
- "accessories": [
-     {
-         "accessory": "HC-SR501",
-         "name": "Motion Sensor",
-         "pinId": 24
-     }
- ]
+ "platforms": [
+     {
+         "platform": "HcSr501Platform",
+         "name": "Motion Sensors",
+         "sensors": [
+             {
+                 "name": "Motion Sensor",
+                 "pin": 24
+             }
+         ]
+     }
+ ]
```

The old `pinId` key is still accepted within a sensor but is deprecated — use `pin` instead.
