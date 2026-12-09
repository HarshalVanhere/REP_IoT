import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase, main
from unittest.mock import patch
from tempfile import TemporaryDirectory

SCRIPT = Path(__file__).resolve().parents[2] / 'deploy' / 'backup-esp32-flash.py'
spec = importlib.util.spec_from_file_location('backup_esp32_flash', SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class BackupTests(TestCase):
    def test_active_backend_blocks_before_hardware(self):
        active = SimpleNamespace(stdout='active\n', returncode=0)
        with TemporaryDirectory() as tmp, patch.object(module.os, 'geteuid', return_value=0, create=True), \
                patch.object(module.subprocess, 'run', return_value=active), patch.object(module, 'command') as command:
            with self.assertRaisesRegex(RuntimeError, 'inactive backend'):
                module.execute(tmp, 'python', '/dev/ttyUSB0', 'cnc-backend.service')
            command.assert_not_called()
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_fake_isolated_device_backup_is_complete_and_not_marked_restored(self):
        def process(args, **kwargs):
            return SimpleNamespace(stdout='inactive\n', returncode=3) if args[0] == 'systemctl' else SimpleNamespace(returncode=1)
        def command(args, **kwargs):
            if args[-1] == 'flash-id':
                return SimpleNamespace(stdout='MAC: 8c:94:df:90:0a:88\nDetected flash size: 4MB\n')
            Path(args[-1]).write_bytes(bytes(module.FLASH_SIZE))
            return SimpleNamespace(stdout='')
        with TemporaryDirectory() as tmp, patch.object(module.os, 'geteuid', return_value=0, create=True), \
                patch.object(module.subprocess, 'run', side_effect=process), \
                patch.object(module.shutil, 'which', return_value='/usr/bin/fuser'), \
                patch.object(module.os, 'fchmod', create=True), patch.object(module, 'sync_directory'), \
                patch.object(Path, 'is_char_device', return_value=True), patch.object(module, 'command', side_effect=command):
            result = module.execute(tmp, 'python', '/dev/ttyUSB0', 'cnc-backend.service')
            self.assertEqual(result['bytes'], module.FLASH_SIZE)
            self.assertFalse(result['restoreTested'])
            self.assertFalse(result['offDeviceCopyVerified'])
            self.assertTrue(Path(result['file']).is_file())


if __name__ == '__main__':
    main()
