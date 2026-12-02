"""Keep ``python -m clawbridge`` working during the 0.2 transition."""

from steerwx.cli import main


if __name__ == "__main__":
    raise SystemExit(main())
