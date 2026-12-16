"""Build Places' local map assets from Natural Earth v5.1.2 GeoJSON.

Download the five named layers from github.com/nvkelso/natural-earth-vector/tree/v5.1.2/geojson
into a directory, preserving the ne_*.geojson names, then pass that directory to this script.
Natural Earth is public domain (naturalearthdata.com/about/terms-of-use/).
Use --bangladesh-osm with the Geofabrik Bangladesh PBF extract (requires the osmium package
only when generating assets). The separate road layer is distributed under ODbL 1.0.
Sources: download.geofabrik.de/asia/bangladesh.html and openstreetmap.org/copyright.
"""

import argparse
import gzip
import json
from collections import defaultdict
from math import floor, hypot
from pathlib import Path


def points(coordinates):
    return [[round(x, 4), round(y, 4)] for x, y, *_ in coordinates]


def line_points(coordinates):
    """Keep end points and remove vertices less than roughly 50 m apart."""
    path = points(coordinates)
    kept = [path[0]]
    for x, y in path[1:-1]:
        last_x, last_y = kept[-1]
        if (x - last_x) ** 2 + (y - last_y) ** 2 >= 0.0005 ** 2:
            kept.append([x, y])
    return [*kept, path[-1]]


def geometries(features, single, multiple):
    for feature in features:
        geometry = feature["geometry"]
        if geometry["type"] == single:
            yield geometry["coordinates"]
        elif geometry["type"] == multiple:
            yield from geometry["coordinates"]


def build(source):
    def layer(name):
        return json.loads((source / f"ne_{name}.geojson").read_text())["features"]

    highways = [feature for feature in layer("10m_roads") if feature["properties"]["type"] == "Major Highway"]
    cities = sorted(layer("10m_populated_places"), key=lambda f: f["properties"]["POP_MAX"], reverse=True)
    rivers = [
        feature for feature in layer("10m_rivers_lake_centerlines")
        if feature["properties"]["scalerank"] <= 7 or feature["properties"].get("region") == "Asia"
    ]
    return {
        "land": [[points(ring) for ring in polygon] for polygon in geometries(layer("50m_land"), "Polygon", "MultiPolygon")],
        "borders": [line_points(line) for line in geometries(layer("50m_admin_0_boundary_lines_land"), "LineString", "MultiLineString")],
        "rivers": [line_points(line) for line in geometries(rivers, "LineString", "MultiLineString")],
        "roads": [line_points(line) for line in geometries(highways, "LineString", "MultiLineString")],
        "cities": [
            [*points([feature["geometry"]["coordinates"]])[0], props["NAME"], props["POP_MAX"], props["SCALERANK"]]
            for feature in cities
            if (props := feature["properties"])["NAME"]
        ],
    }


def bangladesh_layers(source):
    import osmium

    road_types = {"motorway", "trunk", "primary", "secondary"}
    local_types = {"tertiary": 0, "unclassified": 0, "residential": 1, "living_street": 1, "service": 2}
    place_types = {"town": 0, "suburb": 0, "village": 1, "quarter": 1, "neighbourhood": 2, "hamlet": 2}
    roads = []
    tiles = defaultdict(lambda: {"roads": [], "labels": []})

    def tile_coord(degrees):
        # Quarter-degree cells. Round GPS degrees before multiplying to match the tile bounds.
        return floor(round(degrees, 5) * 4)

    def add_label(x, y, rank, tags):
        name = tags.get("name:bn") or tags.get("name") or tags.get("name:en")
        if name and name.strip():
            tiles[tile_coord(x), tile_coord(y)]["labels"].append([round(x, 5), round(y, 5), rank, name.strip()])

    def in_region(x, y):
        return 87.5 <= x <= 93.5 and 20 <= y <= 27.5

    processor = osmium.FileProcessor(source).with_locations().with_filter(osmium.filter.KeyFilter("place", "highway"))
    for entity in processor:
        if entity.is_node():
            rank = place_types.get(entity.tags.get("place"))
            if rank is not None and entity.location.valid() and in_region(entity.lon, entity.lat):
                add_label(entity.lon, entity.lat, rank, entity.tags)
            continue
        if not entity.is_way():
            continue
        kind = entity.tags.get("highway")
        rank = local_types.get(kind)
        if kind not in road_types and rank is None:
            continue
        nodes = [(node.lon, node.lat) for node in entity.nodes if node.location.valid()]
        if len(nodes) < 2 or any(not in_region(*node) for node in nodes):
            continue
        if kind in road_types:
            roads.append(line_points(nodes))
        else:
            # Keep short runs to avoid copying a long road into many neighbouring tiles.
            for start in range(0, len(nodes) - 1, 32):
                run = nodes[start:start + 33]
                xs, ys = zip(*run)
                encoded = [round(value, 5) for point in run for value in point]
                y_bounds = range(tile_coord(min(ys)), tile_coord(max(ys)) + 1)
                for x in range(tile_coord(min(xs)), tile_coord(max(xs)) + 1):
                    for y in y_bounds:
                        tiles[x, y]["roads"].append([rank, encoded])
        if any(entity.tags.get(key) for key in ("name:bn", "name", "name:en")):
            a, b = max(zip(nodes, nodes[1:]), key=lambda pair: hypot(pair[1][0]-pair[0][0], pair[1][1]-pair[0][1]))
            if hypot(a[0]-b[0], a[1]-b[1]) > 0.00015:
                add_label((a[0]+b[0])/2, (a[1]+b[1])/2, 3, entity.tags)
    if not roads:
        raise ValueError("The Bangladesh extract did not contain any main roads")
    return roads, tiles


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("--bangladesh-osm", type=Path)
    args = parser.parse_args()
    output = Path(__file__).resolve().parents[1] / "frontend" / "src" / "assets"
    (output / "natural-earth.json").write_text(json.dumps(build(args.source), separators=(",", ":")))
    if args.bangladesh_osm:
        roads, tiles = bangladesh_layers(args.bangladesh_osm)
        regional = {
            "source": "© OpenStreetMap contributors via Geofabrik",
            "license": "ODbL 1.0 https://www.openstreetmap.org/copyright",
            "roads": roads,
        }
        (output / "bangladesh-roads.json").write_text(json.dumps(regional, separators=(",", ":")))
        detail = output / "bangladesh-detail"
        detail.mkdir(exist_ok=True)
        for (x, y), tile in tiles.items():
            encoded = json.dumps(tile, separators=(",", ":"), ensure_ascii=False).encode()
            (detail / f"{x}_{y}.json.gz").write_bytes(gzip.compress(encoded, compresslevel=6, mtime=0))


if __name__ == "__main__":
    main()
