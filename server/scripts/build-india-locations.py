#!/usr/bin/env python3
"""Build the India Post catalogue with GeoNames and optional LGD settlement mappings."""

import argparse
import csv
import gzip
import hashlib
import json
import math
import re
import unicodedata
from collections import defaultdict
from pathlib import Path
from zipfile import ZipFile


def key(value):
    ascii_fold = ''.join(c for c in unicodedata.normalize('NFKD', value) if not unicodedata.combining(c))
    return re.sub(r'[^\w]+', '', ascii_fold.casefold().replace('&', ' and '))


def state_name(value):
    return re.sub(r'^The ', '', value.strip().title()).replace(' And ', ' and ')


def office_name(value):
    return re.sub(r'\s+(?:(?:[bshg]\s*\.?\s*o)|g\s*\.?\s*p\s*\.?\s*o)\.?$', '', value.strip(), flags=re.I)


def coordinates(lat, lon):
    try:
        lat, lon = (float(lat), float(lon))
    except ValueError:
        return None
    return (lat, lon) if 6 <= lat <= 39 and 67 <= lon <= 98 else None


def nearby(first, second, radius):
    lat, lon = first
    other_lat, other_lon = second
    east = (lon - other_lon) * math.cos(math.radians((lat + other_lat) / 2))
    return math.hypot(lat - other_lat, east) * 111 <= radius


def rows(path):
    with ZipFile(path) as data, data.open('IN.txt') as stream:
        for line in stream:
            yield line.decode('utf-8').rstrip('\n\r').split('\t')


def lgd_settlements(path, states, gaps, urban):
    name_column = 'Localbody Name' if urban else 'Village Name'
    settlements = defaultdict(set)
    with path.open(encoding='utf-8-sig', newline='') as stream:
        for row in csv.DictReader(stream):
            state = states.get(key(state_name(row['State Name'])))
            pin = row['Pincode'].strip()
            if (pin, state) not in gaps:
                continue
            name = ' '.join(row[name_column].split())
            if urban:
                body_type = row['Localbody Type Name'].split('(')[0].strip()
                if body_type:
                    name = re.sub(r'\s+' + re.escape(body_type) + r'$', '', name, flags=re.I)
            else:
                # LGD names can end with a Census Town marker or a cadastral number.
                name = re.sub(r'\s*\((?:CT|\d[\dA-Z -]*)\)$', '', name, flags=re.I).strip()
            if name and key(name) not in {'na', 'nil', 'null'}:
                settlements[(pin, state)].add(name)
    return settlements


def build(post, postal_zip, places_zip, verified_cities=None, lgd_urban=None, lgd_villages=None):
    with post.open(encoding='utf-8-sig', newline='') as stream:
        # The published CSV uses camel-case headers. The current OGD export also uses lowercase headers.
        offices = [{k.lower().strip(): v.strip() for k, v in row.items()} for row in csv.DictReader(stream)]
    offices = [r for r in offices if re.fullmatch(r'[1-9][0-9]{5}', r['pincode']) and r['statename'] and r['officename']]
    states = {key(state_name(r['statename'])): state_name(r['statename']) for r in offices}
    if len(states) != 36:
        raise ValueError(f'Expected all 36 states and union territories, got {len(states)}. Review source names and coverage.')
    overrides = defaultdict(set)
    if verified_cities:
        with verified_cities.open(encoding='utf-8-sig', newline='') as stream:
            for row in csv.DictReader(stream):
                state = states[key(state_name(row['state']))]
                city = row['city'].strip()
                if not city:
                    raise ValueError('A reviewed city mapping must contain a city.')
                overrides[(row['pincode'].strip(), state, key(row['locality']))].add(city)

    postal_names = defaultdict(set)
    for row in rows(postal_zip):
        if row[7].strip().upper() not in ('', 'NA', 'N/A'):
            postal_names[(row[1], key(office_name(row[2])))].add(row[7])

    state_codes = {}
    places = defaultdict(dict)
    city_master = set()
    for f in rows(places_zip):
        if f[6:8] == ['A', 'ADM1']:
            canonical = re.sub(r'^(?:State of |Union Territory of |National Capital Territory of )', '', f[2])
            if key(canonical) in states:
                state_codes[f[10]] = states[key(canonical)]
    for f in rows(places_zip):
        state = state_codes.get(f[10])
        accepted = f[7] in {'PPLC', 'PPLA', 'PPLA2', 'PPLA3', 'PPLA4', 'PPL', 'PPLG'}
        point = coordinates(f[4], f[5])
        if not state or f[6] != 'P' or not accepted or not point:
            continue
        city = f[1]
        if f[7] not in {'PPL', 'PPLG'}:
            city_master.add((state, city))
        for name in {f[1], f[2], *f[3].split(',')}:
            alias = key(name)
            if len(alias) >= 4 or name == city:
                places[(state, alias)][f[0]] = (city, point, name in {f[1], f[2]})

    records = set()
    matched_overrides = set()
    for row in offices:
        state = states[key(state_name(row['statename']))]
        pin, locality = row['pincode'], row['officename']
        office = office_name(locality)
        gps = coordinates(row.get('latitude', ''), row.get('longitude', ''))

        def candidates(names, radius, needs_coordinates=False):
            if not gps and needs_coordinates:
                return set()
            matches = [(city, primary) for name in names for city, point, primary in places.get((state, key(name)), {}).values()
                       if not gps or nearby(gps, point, radius)]
            return {city for city, primary in matches if primary} or {city for city, _ in matches}

        office_key = (pin, state, key(locality))
        if office_key in overrides:
            matched_overrides.add(office_key)
            for city in overrides[office_key]:
                city_master.add((state, city))
                records.add((pin, state, city, locality))
            continue
        cities = candidates([office], 20)
        if not cities:
            # A named subdistrict is usable only when it independently matches a nearby populated place.
            cities = candidates(postal_names[(pin, key(office))], 15, needs_coordinates=True)
        city = next(iter(cities)) if len(cities) == 1 else None
        if city:
            city_master.add((state, city))
        records.add((pin, state, city, locality))
    if unmatched := overrides.keys() - matched_overrides:
        raise ValueError(f'{len(unmatched)} reviewed mappings refer to an unknown India Post record.')
    gaps = {(pin, state) for pin, state, _, _ in records} - {(pin, state) for pin, state, city, _ in records if city}
    settlements = set()
    for path, urban in ((lgd_urban, True), (lgd_villages, False)):
        if not path:
            continue
        matches = lgd_settlements(path, states, gaps, urban)
        for (pin, state), names in matches.items():
            for name in names:
                city_master.add((state, name))
                settlements.add((pin, state, name))
    files = (post, postal_zip, places_zip, verified_cities, lgd_urban, lgd_villages)
    digest = {}
    for path in filter(None, files):
        with path.open('rb') as stream:
            digest[path.name] = hashlib.file_digest(stream, 'sha256').hexdigest()
    source = 'Department of Posts (OGD India) and GeoNames'
    if lgd_urban or lgd_villages:
        source += ' and Ministry of Panchayati Raj (Local Government Directory)'
    return {'source': source, 'inputs': digest, 'settlements': sorted(settlements),
            'states': sorted(states.values()), 'cities': sorted(city_master),
            'offices': sorted(records, key=lambda row: (row[0], row[1], row[2] or '', row[3]))}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ('india_post_csv', 'geonames_postal_zip', 'geonames_places_zip', 'output'):
        parser.add_argument(argument, type=Path)
    parser.add_argument('--verified-cities', type=Path, help='Optional reviewed CSV of pincode,state,city,locality')
    parser.add_argument('--lgd-urban', type=Path, help='LGD pincode_urban CSV for municipalities')
    parser.add_argument('--lgd-villages', type=Path, help='LGD pincode_villages CSV for rural settlements')
    args = parser.parse_args()
    result = build(args.india_post_csv, args.geonames_postal_zip, args.geonames_places_zip,
                   args.verified_cities, args.lgd_urban, args.lgd_villages)
    args.output.write_bytes(gzip.compress(json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode(), mtime=0))
    print(f"{len(result['states'])} states, {len(result['cities'])} places, {len(result['offices'])} post-office records, "
          f"{len(result['settlements'])} LGD PIN-to-place mappings")
