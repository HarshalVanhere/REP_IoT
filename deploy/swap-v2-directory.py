"""Switch two sibling application directories with both backend services stopped.

Only src or dist are supported. The previous directory is retained. This tool
does not manage services, databases, firmware, acceptance or configuration.
"""
import argparse
from pathlib import Path


def switch(parent, name, rollback=False):
    parent = parent.resolve(strict=True)
    if name not in ('src', 'dist') or parent.name != {'src': 'backend', 'dist': 'frontend'}[name]:
        raise ValueError('Expected backend/src or frontend/dist')
    live = parent / name
    staged = parent / (name + ('.v2-previous' if rollback else '.v2-staged'))
    saved = parent / (name + ('.v2-withdrawn' if rollback else '.v2-previous'))
    for path in (live, staged, saved):
        if path.resolve().parent != parent or path.is_symlink():
            raise ValueError('Linked directory rejected')
    marker = 'server.js' if name == 'src' else 'index.html'
    if not all((p / marker).is_file() for p in (live, staged)) or saved.exists():
        raise ValueError('Incomplete source or occupied backup destination')
    live.rename(saved)
    try:
        staged.rename(live)
    except OSError:
        saved.rename(live)
        raise
    print(f'Active {live}; retained {saved}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('parent', type=Path)
    parser.add_argument('name', choices=['src', 'dist'])
    parser.add_argument('--rollback', action='store_true')
    args = parser.parse_args()
    switch(args.parent, args.name, args.rollback)
