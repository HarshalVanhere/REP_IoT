# ESP32 data firmware — new stations

Build: `73d2816a4618a453944f7fa6efebb6e0ca98e169aea652a05b751708653ce251`.
Application SHA-256: `5412ce5fd4f3fb9532487e9040ba6a5ef347add366e6e4ce487446ccaab1e0c0`.
Arduino ESP32 core: 3.1.1; target: `esp32:esp32:esp32`, classic ESP32, 4 MB flash.
This is the common data firmware with a provisional 100 ppm clock budget.
Machine identity and credentials belong to the Pi configuration, not a firmware edit.

Use the packaged merged image only on a **blank, compatible 4 MB classic ESP32**.
It includes bootloader, partition table and application. Do not use it on ESP32-C3/S3
or overwrite an existing station's flash/journal. Preserve and review an existing
board's backup and partition layout before any update.

With CNC control disconnected, identify the selected board and serial device using
the installation's esptool. Stop the new station's gateway before accessing serial.
After confirming chip and flash size, write the complete blank-board image at address 0:

```sh
python3 -m esptool --chip esp32 --port /dev/serial/by-id/ACTUAL_DEVICE flash_id
python3 -m esptool --chip esp32 --port /dev/serial/by-id/ACTUAL_DEVICE write_flash 0x0 firmware/release/esp32_cnc_monitor.ino.merged.bin
python3 -m esptool --chip esp32 --port /dev/serial/by-id/ACTUAL_DEVICE verify_flash 0x0 firmware/release/esp32_cnc_monitor.ino.merged.bin
```

Replace the serial path. These commands use esptool's underscore command spelling;
use the installed tool's help if its version requires hyphenated spelling.
Do not continue after a write or verification error.

The verified merged layout contains bootloader at `0x1000`, partition table at
`0x8000`, and the 347,968-byte application at `0x10000`. Application-only updates
require a separately reviewed current boot/OTA layout; this is not an instruction
to overwrite an arbitrary active partition.

Start the gateway and confirm the advertised build ID and 100 ppm value, fresh
heartbeat, journal health and clock evidence. Keep control disabled. Use the
new-machine guide for unique registration, PPC and separate data/control acceptance.
The pilot's signed acceptance must never be copied as another machine's record.
