import json

from backend.match_learning import MODEL_KEY, contract, fingerprint, samples, status


def test_training_readiness_and_runtime_use_are_distinct(services):
    db = services.db
    with db.connect() as conn:
        model = dict(version=1, contract=contract(db.path), feedback=fingerprint(samples(conn)),
                     coefficients=[1, 2, 3], intercept=0)
        conn.execute("INSERT INTO settings VALUES (?,?)", (MODEL_KEY, json.dumps(model)))

    default = status(db)
    assert default["grouping_mode"] == "planner"
    assert default["classifier_ready"] is True
    assert default["active"] is False

    with db.connect() as conn:
        conn.execute("INSERT INTO settings VALUES ('assign_during_scan', 'true')")
    optional = status(db)
    assert optional["grouping_mode"] == "scan_assignment"
    assert optional["active"] is True

    with db.connect() as conn:
        model["feedback"] = "stale"
        conn.execute("UPDATE settings SET value=? WHERE key=?", (json.dumps(model), MODEL_KEY))
    assert status(db)["classifier_ready"] is False
    assert status(db)["active"] is False
