import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('clock_evidence', Path(__file__).resolve().parents[2] / 'deploy/validate-clock-evidence.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ClockEvidenceTests(unittest.TestCase):
    def rows(self, rate, hours=24):
        elapsed = hours * 3600000
        return [{'boot_id': 'test', 'sent_utc_ms': 1700000000000 + t,
                 'anchor_monotonic_ms': round(t * (1 + rate / 1e6)),
                 'ntp_uncertainty_ms': 1000, 'round_trip_ms': 50} for t in [0, elapsed]]

    def test_supported_average(self):
        self.assertTrue(module.assess(self.rows(-24), 100)['observedAverageRateSupported'])

    def test_outside_budget(self):
        result = module.assess(self.rows(500), 100)
        self.assertEqual(result['windowCounts']['outside'], 1)
        self.assertFalse(result['observedAverageRateSupported'])

    def test_short_run_is_not_pass(self):
        self.assertFalse(module.assess(self.rows(0, 1), 100)['observedAverageRateSupported'])

    def test_boots_are_not_combined(self):
        rows = self.rows(0)
        rows[-1]['boot_id'] = 'different'
        self.assertFalse(module.assess(rows, 100)['observedAverageRateSupported'])

    def test_inconclusive_window_is_not_supported(self):
        self.assertFalse(module.assess(self.rows(99.99), 100)['observedAverageRateSupported'])

    def test_missing_uncertainty_rejected(self):
        rows = self.rows(0)
        rows[0]['ntp_uncertainty_ms'] = None
        with self.assertRaises(ValueError): module.assess(rows, 100)

    def test_negative_uncertainty_rejected(self):
        rows = self.rows(0)
        rows[0]['ntp_uncertainty_ms'] = -1
        with self.assertRaises(ValueError): module.assess(rows, 100)

    def test_invalid_epoch_rejected(self):
        rows = self.rows(0)
        rows[0]['sent_utc_ms'] = 1
        with self.assertRaises(ValueError): module.assess(rows, 100)

    def test_requires_explicit_positive_limit_and_nonempty_evidence(self):
        with self.assertRaises(ValueError): module.assess(self.rows(0), 0)
        with self.assertRaises(ValueError): module.assess([], 100)


if __name__ == '__main__':
    unittest.main()
