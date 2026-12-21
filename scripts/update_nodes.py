# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx"]
# ///
"""Refresh data/nodes.json and data/consumers.json.

Node capabilities endpoints don't send CORS headers, so the browser often can't
read them; this snapshot is the fallback. The node list itself comes from the
StaticPortal sync of the VAMDC registry (the registry's SOAP API isn't usable
from a browser either).
"""

import json
import sys
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import httpx

SRC = "https://raw.githubusercontent.com/VAMDC/StaticPortal/main/src/data/"
OUT = Path(__file__).resolve().parent.parent / "data"
AVAIL_ID = "ivo://ivoa.net/std/VOSI#availability"
CAPS_ID = "ivo://ivoa.net/std/VOSI#capabilities"
TAP_ID = "ivo://vamdc/std/VAMDC-TAP"


def local(tag):
    return tag.rsplit("}", 1)[-1]


def candidates(tap):
    tap = tap if tap.endswith("/") else tap + "/"
    yield tap + "capabilities"
    for suffix in ("TAP/", "tap/"):
        if tap.endswith(suffix):
            yield tap[: -len(suffix)] + "VOSI/capabilities"


def parse_caps(text):
    root = ET.fromstring(text)
    out = {"restrictables": [], "returnables": [], "sampleQueries": [], "processors": []}
    for cap in root.iter():
        if local(cap.tag) != "capability":
            continue
        sid = cap.get("standardID")
        urls = [e.text.strip() for e in cap.iter() if local(e.tag) == "accessURL" and e.text]
        if sid == AVAIL_ID and urls:
            out["availabilityURL"] = urls[0]
        elif sid == CAPS_ID and urls:
            out["capabilitiesURL"] = urls[0]
        elif sid == TAP_ID:
            if urls:
                out["tapURL"] = urls[0]
            for e in cap:
                name, val = local(e.tag), (e.text or "").strip()
                if not val:
                    continue
                if name in ("restrictable", "returnable", "sampleQuery"):
                    out[name + "s" if name != "sampleQuery" else "sampleQueries"].append(val)
                elif name == "application":
                    out["processors"].append(val)
                elif name in ("versionOfStandards", "versionOfSoftware"):
                    out[name] = val
    return out


def probe(client, node):
    entry = {
        "ivoId": node["id"],
        "title": node["name"],
        "tapURL": node["url"],
        "restrictables": node.get("restrictables", []),
    }
    for url in candidates(node["url"]):
        try:
            r = client.get(url)
            if r.status_code != 200 or "capabilit" not in r.text:
                continue
            caps = parse_caps(r.text)
        except Exception:
            continue
        # Nodes often advertise a wrong accessURL (http behind a TLS proxy, internal
        # hostnames); keep the registered one and record the advertised one.
        advertised = caps.pop("tapURL", None)
        if advertised and advertised.rstrip("/") != node["url"].rstrip("/"):
            entry["advertisedTapURL"] = advertised
        entry.update({k: v for k, v in caps.items() if v})
        entry["capabilitiesURL"] = url
        entry["capsCORS"] = r.headers.get("access-control-allow-origin") is not None
        break
    else:
        entry["capabilitiesError"] = "no reachable capabilities endpoint"
    return entry


def write_if_changed(path, key, items):
    """Keep the old file (and its timestamp) when only the timestamp would change."""
    if path.exists() and json.loads(path.read_text()).get(key) == items:
        return
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
    path.write_text(json.dumps({"generated": stamp, "source": SRC + path.name, key: items}, indent=1))


def main():
    with httpx.Client(timeout=20, follow_redirects=True) as client:
        nodes = client.get(SRC + "nodes.json").json()
        consumers = client.get(SRC + "consumers.json").json()
        with ThreadPoolExecutor(16) as ex:
            entries = list(ex.map(lambda n: probe(client, n), nodes))
    entries.sort(key=lambda e: e["title"].lower())
    write_if_changed(OUT / "nodes.json", "nodes", entries)
    write_if_changed(OUT / "consumers.json", "consumers", consumers)
    ok = sum("capabilitiesURL" in e for e in entries)
    print(f"{len(entries)} nodes, {ok} with capabilities, {len(consumers)} consumers", file=sys.stderr)
    for e in entries:
        if "capabilitiesError" in e:
            print("  no caps:", e["tapURL"], file=sys.stderr)


if __name__ == "__main__":
    main()
