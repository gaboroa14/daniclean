"""Vercel entry point: every request (see vercel.json) is handled by the daniclean FastAPI app."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("DANICLEAN_DATA_DIR", "/tmp/daniclean")

from planclean.web.app import app  # noqa: E402,F401
