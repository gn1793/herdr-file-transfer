"""Scoped, reversible popup binding. Install on the Herdr server hosting the panes."""

import argparse
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent


def main():
    """Compatibility launcher for the shared, receipt-aware installer."""
    parser = argparse.ArgumentParser()
    for flag in ['remove', 'check', 'build', 'no-reload', 'no-shortcut']:
        parser.add_argument('--' + flag, action='store_true')
    args = parser.parse_args()
    cmd = ['node', str(HERE.parents[1] / 'hmf'), 'remove' if args.remove else 'install', 'rich-viewer']
    if args.check:
        cmd.append('--dry-run')
    if args.no_reload:
        cmd.append('--no-reload')
    if args.no_shortcut:
        cmd.append('--no-shortcut')
    return subprocess.call(cmd)


if __name__ == '__main__':
    sys.exit(main())
