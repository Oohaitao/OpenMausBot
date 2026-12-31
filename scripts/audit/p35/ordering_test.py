"""The next prefix needs the previous pair, never a pre-existing answer for itself."""
import unittest
from reserve_read import permitted, validate_files
from verify import private

class EpisodeOrder(unittest.TestCase):
    def test_previous_pair_permits_next_untouched_prefix(self):
        self.assertEqual(permitted(0),validate_files()[0])
        self.assertEqual(permitted(1),validate_files()[1])

    def test_stop_at_first_gap_or_end(self):
        roster=validate_files()
        for i in range(1,len(roster)):
            ready=all((private/f"reserve-1-{i-1:02}-{arm}.seal").exists() for arm in ("V0","V2"))
            if not ready:
                with self.assertRaises(ValueError):
                    permitted(i)
            else:
                self.assertEqual(permitted(i),roster[i])
        for i in (-1,12):
            with self.assertRaises(ValueError):
                permitted(i)
