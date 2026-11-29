// Reads SumatraPDF's settings file (SumatraPDF-settings.txt) for the one-time
// import. Its format ("SquareTree") as JSON, for the UI to pick from:
//
//   Key = value          -> "Key": "value"
//   Key [ … ]            -> "Key": { … }
//   Key [ [ … ] [ … ] ]  -> "Key": [ { … }, { … } ]   (only anonymous children)
//   # or ; at line start -> comment
//
// e.g. FileStates [ [ FilePath = a.pdf  PageNo = 3 ] ] ->
//      {"FileStates": [{"FilePath": "a.pdf", "PageNo": "3"}]}
// The file is only read; it's never changed.

use serde_json::{Map, Value};
use std::path::PathBuf;

const FILE_NAME: &str = "SumatraPDF-settings.txt";

// where SumatraPDF keeps it: installed, then next to a portable exe we
// can't know about (the user picks that one by hand)
pub fn default_path() -> Option<PathBuf> {
    let p = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
        .join("SumatraPDF")
        .join(FILE_NAME);
    p.is_file().then_some(p)
}

enum Item {
    Value(String),
    Node(Vec<(String, Item)>),
}

pub fn parse(text: &str) -> Value {
    let text = text.trim_start_matches('\u{feff}');
    let mut lines = text.lines();
    to_json(parse_node(&mut lines))
}

fn parse_node<'a>(lines: &mut impl Iterator<Item = &'a str>) -> Vec<(String, Item)> {
    let mut items = Vec::new();
    while let Some(raw) = lines.next() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line == "]" {
            break;
        }
        // "[" alone: an anonymous child (an array element)
        if line == "[" {
            items.push((String::new(), Item::Node(parse_node(lines))));
            continue;
        }
        if let Some(key) = line.strip_suffix('[') {
            items.push((key.trim().to_string(), Item::Node(parse_node(lines))));
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            items.push((k.trim().to_string(), Item::Value(v.trim().to_string())));
        }
    }
    items
}

fn to_json(items: Vec<(String, Item)>) -> Value {
    let anonymous = !items.is_empty() && items.iter().all(|(k, _)| k.is_empty());
    if anonymous {
        return Value::Array(items.into_iter().map(|(_, it)| item_json(it)).collect());
    }
    let mut map = Map::new();
    for (k, it) in items {
        if k.is_empty() {
            continue;
        }
        map.insert(k, item_json(it));
    }
    Value::Object(map)
}

fn item_json(it: Item) -> Value {
    match it {
        Item::Value(v) => Value::String(v),
        // an empty "Key [ ]" is an empty list in every place SumatraPDF uses it
        Item::Node(children) if children.is_empty() => Value::Array(Vec::new()),
        Item::Node(children) => to_json(children),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_nested_lists() {
        let text = "\u{feff}# c\nDefaultZoom = fit page\nFileStates [\n\t[\n\t\tFilePath = C:\\a b.pdf\n\t\tPageNo = 3\n\t\tFavorites [\n\t\t\t[\n\t\t\t\tName = intro\n\t\t\t]\n\t\t]\n\t]\n]\nSessionData [\n]\nFixedPageUI [\n\tTextColor = #000000\n]\n";
        let v = parse(text);
        assert_eq!(v["DefaultZoom"], "fit page");
        assert_eq!(v["FileStates"][0]["FilePath"], "C:\\a b.pdf");
        assert_eq!(v["FileStates"][0]["PageNo"], "3");
        assert_eq!(v["FileStates"][0]["Favorites"][0]["Name"], "intro");
        assert_eq!(v["SessionData"], Value::Array(vec![]));
        assert_eq!(v["FixedPageUI"]["TextColor"], "#000000");
    }
}
