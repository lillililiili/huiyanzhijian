"""Validate known good and failing data through the same public command line."""
import subprocess
import sys
from pathlib import Path


def main():
    here = Path(__file__).resolve().parent
    matrix = [
        ("d03", ["d03", "fixtures/d03-{}.json"], "段报告4点"),
        ("d19", ["d19", "fixtures/d19-expected.json", "fixtures/d19-{}.csv"], "不可直接解析为十进制"),
        ("r28", ["r28", "fixtures/r28-{}.json", "--report", "RPT-TRAIN-01"], "指向别的任务或记录"),
    ]
    for name, command, error in matrix:
        for kind, expected_exit in (("good", 0), ("bad", 1)):
            args = [arg.format(kind) for arg in command]
            result = subprocess.run([sys.executable, "-X", "utf8", "-B", "verify_cases.py", *args],
                                    cwd=here, encoding="utf-8", capture_output=True)
            expected_text = ("PASS " if kind == "good" else "FAIL ") + name
            output = result.stdout + result.stderr
            if result.returncode != expected_exit or expected_text not in output or (kind == "bad" and error not in output):
                print(f"FAIL {name}/{kind}: {output}", file=sys.stderr)
                return 1
            print(f"{name}/{kind}: expected exit {expected_exit} confirmed")
    print("6/6 offline positive and negative checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
