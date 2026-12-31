from copy import deepcopy
import json
from pathlib import Path
import unittest

import validate_learning

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "learning-valid.json"


class LearningContractTest(unittest.TestCase):
    def setUp(self):
        self.data = json.loads(FIXTURE.read_text(encoding="utf-8"))

    def assert_invalid(self, mutator):
        invalid = deepcopy(self.data)
        mutator(invalid)
        with self.assertRaises(ValueError):
            validate_learning.validate("demo", invalid)

    def test_valid_fixture(self):
        validate_learning.validate("demo", self.data)

    def test_foreign_account(self):
        def mutate(d):
            d["input"]["topics"][0]["accountId"] = "other"

        self.assert_invalid(mutate)

    def test_duplicate_ids(self):
        def mutate(d):
            d["input"]["topics"].append(deepcopy(d["input"]["topics"][0]))

        self.assert_invalid(mutate)

    def test_conflicting_event_payload(self):
        def mutate(d):
            dup = deepcopy(d["input"]["progressEvents"][0])
            dup["offset"] = 50
            dup["heardThrough"] = 50
            d["input"]["progressEvents"].append(dup)

        self.assert_invalid(mutate)

    def test_conflicting_package_revision(self):
        def mutate(d):
            dup = deepcopy(d["input"]["packages"][1])
            dup["entries"][0]["resumeOffset"] = 10
            d["input"]["packages"].append(dup)

        self.assert_invalid(mutate)

    def test_reused_occurrence(self):
        def mutate(d):
            d["input"]["packages"][1]["entries"][0]["occurrenceId"] = "occ-1"

        self.assert_invalid(mutate)

    def test_broken_lineage(self):
        def mutate(d):
            d["input"]["variants"][0]["originalTextHash"] = "deadbeef"

        self.assert_invalid(mutate)

    def test_partial_completion(self):
        def mutate(d):
            d["input"]["progressEvents"][1]["completedAt"] = "2026-03-02T08:30:00Z"

        self.assert_invalid(mutate)

    def test_schema_error(self):
        def mutate(d):
            d["version"] = 2

        self.assert_invalid(mutate)


if __name__ == "__main__":
    unittest.main()
