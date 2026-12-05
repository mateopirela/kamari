import manual_finder.icecat as icecat


def test_real_script_loads(monkeypatch):
    icecat._cache.clear()
    try:
        assert icecat._SCRIPT.is_file()
        mod = icecat._load_uncached()
        assert mod is not None
        assert hasattr(mod, "resolve_owner_manual") and hasattr(mod, "manufacturer_support_url")
    finally:
        icecat._cache.clear()


def test_broken_script_reports_once_to_stderr(tmp_path, monkeypatch, capsys):
    bad = tmp_path / "bad.py"
    bad.write_text("raise ValueError('x')\n")
    monkeypatch.setattr(icecat, "_SCRIPT", bad)
    assert icecat._load_uncached() is None
    err = capsys.readouterr().err
    assert err.strip() == "icecat: script failed to load (ValueError)"
