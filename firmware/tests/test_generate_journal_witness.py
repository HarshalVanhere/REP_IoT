import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
GEN = ROOT / 'firmware' / 'tests' / 'generate_journal_witness.py'


class WitnessGenerationTests(unittest.TestCase):
    def test_all_stage_builds_are_isolated_and_archive_only(self):
        names = ['before_append_write', 'after_append_write', 'after_append_flush',
                 'after_replacement_flush', 'after_metadata_flush', 'after_metadata_publish',
                 'after_original_backup', 'after_replacement_install', 'after_backup_remove']
        with tempfile.TemporaryDirectory(dir=ROOT / 'build-check') as temp:
            for name in names:
                target = Path(temp) / name
                result = subprocess.run([sys.executable, str(GEN), '--stage', name, '--output', str(target)],
                                        capture_output=True, text=True, check=True)
                metadata = json.loads(result.stdout)
                sketch = target / 'esp32_cnc_monitor'
                generated = (sketch / 'esp32_cnc_monitor.ino').read_text(encoding='utf-8')
                header = (sketch / 'journal_witness.h').read_text(encoding='utf-8')
                self.assertEqual(generated.count(f'journalWitness("{name}");'), 1)
                self.assertIn('#error "Journal witness image must never be a production build"', header)
                self.assertTrue(metadata['archiveOnly'])
                self.assertFalse(metadata['witnessesInsideFlashOperation'])

    def test_refuses_output_outside_isolated_build_directory(self):
        with tempfile.TemporaryDirectory() as temp:
            result = subprocess.run([sys.executable, str(GEN), '--stage', 'after_append_write',
                                     '--output', str(Path(temp) / 'outside')], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((Path(temp) / 'outside').exists())


if __name__ == '__main__':
    unittest.main()
