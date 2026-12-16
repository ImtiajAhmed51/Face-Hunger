import numpy as np

from backend.reidentify import _nearest_group_centres


def test_tiled_nearest_centres_match_dense_scores_and_preserve_ties():
    rng = np.random.default_rng(12)
    centres = rng.standard_normal((41, 16)).astype(np.float32)
    centres /= np.linalg.norm(centres, axis=1, keepdims=True)
    centres[[1, 17, 40]] = centres[0]
    full = centres @ centres.T
    np.fill_diagonal(full, -np.inf)
    checkpoints = []
    indices, scores = _nearest_group_centres(centres, lambda: checkpoints.append(True), block_size=8)
    assert np.array_equal(indices, full.argmax(axis=1))
    np.testing.assert_allclose(scores, full.max(axis=1), rtol=1e-6)
    assert len(checkpoints) == 6
