"""Train a window recommendation tree on SAD v1.4 rule labels."""

import argparse
from datetime import datetime, timedelta, timezone
from itertools import product
import json
from pathlib import Path
import sys

import joblib
import pandas as pd
from sklearn.tree import DecisionTreeClassifier

ARTIFACTS = Path(__file__).resolve().parent / "artifacts"
WEATHER_COLUMNS = (
    "indoor_temperature", "indoor_humidity", "outdoor_humidity",
    "outdoor_pm25", "outdoor_pm10", "rain_probability_2h",
)
CSV_COLUMNS = (*WEATHER_COLUMNS, "gas_detected", "window_state")
FEATURES = [
    "window_open", "humid", "hot", "air_clean", "air_bad",
    "rain_clear", "rain_expected", "outdoor_drier", "outdoor_wetter",
    "ventilation_hold",
]
MIN_MAX = {"temperature": (-80, 100), "percent": (0, 100), "pm": (0, 10000)}
RAIN_LIMIT = 60


def numeric(value, quantity):
    low, high = MIN_MAX[quantity]
    return value if type(value) in (int, float) and low <= value <= high else None


def weather_features(row):
    temperature = numeric(row.get("indoor_temperature"), "temperature")
    humidity = numeric(row.get("indoor_humidity"), "percent")
    outdoor_humidity = numeric(row.get("outdoor_humidity"), "percent")
    pm25 = numeric(row.get("outdoor_pm25"), "pm")
    pm10 = numeric(row.get("outdoor_pm10"), "pm")
    rain = numeric(row.get("rain_probability_2h"), "percent")
    humidity_known = humidity is not None and outdoor_humidity is not None
    return {
        "window_open": row["window_state"] == "OPEN",
        "humid": humidity is not None and humidity > 70,
        "hot": temperature is not None and temperature > 30,
        "air_clean": pm25 is not None and pm10 is not None and pm25 <= 35 and pm10 <= 80,
        "air_bad": (pm25 is not None and pm25 > 35) or (pm10 is not None and pm10 > 80),
        "rain_clear": rain is not None and rain < RAIN_LIMIT,
        "rain_expected": rain is not None and rain >= RAIN_LIMIT,
        "outdoor_drier": humidity_known and outdoor_humidity < humidity,
        "outdoor_wetter": humidity_known and outdoor_humidity >= humidity,
        "ventilation_hold": row.get("ventilation_hold") is True,
    }


def label_window(features):
    if features["air_bad"]:
        return "CLOSE" if features["window_open"] else "HOLD"
    if ((features["humid"] or features["hot"]) and features["air_clean"]
            and features["rain_clear"] and features["outdoor_drier"]):
        return "HOLD" if features["window_open"] else "OPEN"
    blocked = features["rain_expected"] or features["outdoor_wetter"]
    if features["window_open"] and features["humid"] and blocked and not features["ventilation_hold"]:
        return "CLOSE"
    return "HOLD"


def demo_rows():
    for values in product(
        (26, 31), (60, 74), (50, 85, None), (20, 36, None),
        (50, 81, None), (20, 60, None), ("OPEN", "CLOSED"), (False, True),
    ):
        yield dict(zip((*WEATHER_COLUMNS, "window_state", "ventilation_hold"), values), gas_detected=False)


def read_rows(data_path):
    data = pd.read_csv(data_path, usecols=lambda name: name in (*CSV_COLUMNS, "ventilation_hold"))
    missing = set(CSV_COLUMNS) - set(data.columns)
    if missing:
        raise ValueError("CSV missing columns: " + ", ".join(sorted(missing)))
    for name in WEATHER_COLUMNS:
        data[name] = pd.to_numeric(data[name], errors="raise")
    for row in data.to_dict("records"):
        for name in ("gas_detected", "ventilation_hold"):
            value = row.get(name)
            # CSV string spellings are explicit; empty remains unknown.
            if isinstance(value, str):
                value = {"true": True, "false": False}.get(value.strip().lower())
            row[name] = value if isinstance(value, bool) else None
        yield row


def train(rows, output, source):
    features = [
        weather_features(row)
        for row in rows
        if row.get("gas_detected") is False and row.get("window_state") in ("OPEN", "CLOSED")
    ]
    labels = [label_window(row) for row in features]
    counts = {action: labels.count(action) for action in ("OPEN", "CLOSE", "HOLD")}
    if not all(counts.values()):
        raise ValueError(f"Training needs at least one row for each recommendation: {counts}")
    model = DecisionTreeClassifier(random_state=42)
    model.fit(pd.DataFrame(features, columns=FEATURES), labels)
    output.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump({"schema": 1, "model": model, "source": source}, output)
    return {"artifact": str(output), "label_source": "sad_v1_4_rules", "source": source, "rows": counts}


def parse_time(value):
    if not isinstance(value, str):
        raise ValueError("Expected ISO 8601 time")
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise ValueError("Time must include a timezone")
    return parsed.astimezone(timezone.utc)


def forecast_window(outdoor, now):
    start = now.replace(minute=0, second=0, microsecond=0)
    hours = [start + timedelta(hours=i) for i in range(3)]
    slots = {}
    hourly = outdoor.get("hourly")
    if hourly is not None and not isinstance(hourly, list):
        raise ValueError("outdoor.hourly must be a list")
    for row in hourly or []:
        if not isinstance(row, dict):
            raise ValueError("Each outdoor.hourly item must be an object")
        at = parse_time(row.get("time"))
        if at in hours:
            slots[at] = row
    known = {}
    for at in hours:
        probability = numeric(slots.get(at, {}).get("precipitationProb"), "percent")
        if probability is not None:
            known[at] = probability
    wettest = max(known, key=known.get) if known else None
    maximum = known.get(wettest)
    # Incomplete forecasts cannot establish dry conditions, but can show rain.
    if len(known) != len(hours) and (maximum is None or maximum < RAIN_LIMIT):
        return slots.get(start, {}).get("humidity"), None, None
    return slots.get(start, {}).get("humidity"), maximum, wettest


def recommend(payload, model_path):
    indoor = payload["indoor"]
    outdoor = payload["outdoor"]
    window = payload["window"]
    state = window.get("state")
    gas = indoor.get("gasDetected")
    now = parse_time(payload["asOf"]) if "asOf" in payload else datetime.now(timezone.utc)
    if indoor.get("measuredAt") is not None:
        age = (now - parse_time(indoor["measuredAt"])).total_seconds()
        if age < -30 or age > 15:
            return {"action": "HOLD", "reason": "STALE_INDOOR_DATA"}
    if state not in ("OPEN", "CLOSED"):
        return {"action": "HOLD", "reason": "UNKNOWN_WINDOW_STATE"}
    if gas is True:
        return {"action": "OPEN" if state == "CLOSED" else "HOLD", "reason": "GAS_DETECTED", "owner": "EDGE"}
    if gas is not False:
        return {"action": "HOLD", "reason": "GAS_STATUS_UNKNOWN"}
    if outdoor.get("stale") is not False:
        return {"action": "HOLD", "reason": "OUTDOOR_DATA_UNAVAILABLE"}

    outdoor_humidity, rain, rain_at = forecast_window(outdoor, now)
    features = weather_features({
        "indoor_temperature": indoor.get("temperature"),
        "indoor_humidity": indoor.get("humidity"),
        "outdoor_humidity": outdoor_humidity,
        "outdoor_pm25": outdoor.get("pm25"),
        "outdoor_pm10": outdoor.get("pm10"),
        "rain_probability_2h": rain,
        "window_state": state,
        "ventilation_hold": window.get("ventilationHold"),
    })
    artifact = joblib.load(model_path)
    if artifact.get("schema") != 1:
        raise ValueError("Incompatible window recommendation model")
    model = artifact["model"]
    action = model.predict(pd.DataFrame([features], columns=FEATURES))[0]
    if state == "OPEN" and rain is not None and rain >= RAIN_LIMIT:
        return {
            "action": "CLOSE",
            "reason": "RAIN_FORECAST",
            "precipitationProb": rain,
            "threshold": RAIN_LIMIT,
            "forecastAt": rain_at.isoformat(timespec="milliseconds"),
            "model_source": artifact["source"],
        }
    if action != "HOLD" and action != label_window(features):
        return {"action": "HOLD", "reason": "RULE_CONFLICT", "model_source": artifact["source"]}
    return {"action": str(action), "reason": "WINDOW_MODEL_RECOMMENDATION", "model_source": artifact["source"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    training = commands.add_parser("train")
    mode = training.add_mutually_exclusive_group(required=True)
    mode.add_argument("--data", type=Path)
    mode.add_argument("--demo", action="store_true", help="Use synthetic scenarios to verify the pipeline")
    training.add_argument("--out", type=Path)
    prediction = commands.add_parser("predict")
    prediction.add_argument("--model", type=Path, required=True, help="Load a trusted model produced by train")
    args = parser.parse_args()
    try:
        if args.command == "train":
            source = "synthetic_demo" if args.demo else "recorded_snapshots"
            filename = "window_recommendation_demo.joblib" if args.demo else "window_recommendation.joblib"
            rows = demo_rows() if args.demo else read_rows(args.data)
            result = train(rows, args.out or ARTIFACTS / filename, source)
        else:
            payload = json.loads(sys.stdin.buffer.read())
            if not isinstance(payload, dict) or not all(isinstance(payload.get(name), dict) for name in ("indoor", "outdoor", "window")):
                raise ValueError("Expected indoor, outdoor and window JSON objects")
            result = recommend(payload, args.model)
        print(json.dumps(result))
    except (OSError, ValueError) as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    main()
