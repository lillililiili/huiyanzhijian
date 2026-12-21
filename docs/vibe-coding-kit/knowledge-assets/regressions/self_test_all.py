"""Exercise both public CLI paths for every regression without writing to the repo."""
import subprocess
import sys
from pathlib import Path


def main():
    home = Path(__file__).resolve().parent
    for n in range(1, 35):
        case = f"R{n:02d}"
        for kind, expected in (("good", 0), ("bad", 1)):
            result = subprocess.run(
                [sys.executable, "-X", "utf8", "-B", "check_observations.py", case, "--sample", kind],
                cwd=home, capture_output=True, encoding="utf-8")
            mark = f"{'PASS' if expected == 0 else 'FAIL'} {case}:"
            expected_reason = {
                "R18": "段报告4点",
                "R27": "不可直接解析为十进制",
                "R28": "指向别的任务或记录",
            }.get(case, "不符合本组业务断言")
            output = result.stdout + result.stderr
            wrong_reason = expected == 1 and expected_reason not in output
            if result.returncode != expected or mark not in output or wrong_reason:
                print(f"{case}/{kind}: wrong result {result.returncode}", file=sys.stderr)
                print(result.stdout + result.stderr, file=sys.stderr)
                return 1
        print(f"{case}: good accepted; bad rejected")
    print("68/68 CLI checks passed across R01-R34.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
