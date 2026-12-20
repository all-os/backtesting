use serde::Deserialize;
use serde_json::json;

const MAX_QUERY_BYTES: usize = 256;
const MAX_READ_LINES: usize = 100;
const MAX_SEARCH_RESULTS: usize = 12;

#[derive(Clone, Debug)]
struct Section {
    path: String,
    lines: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub(super) struct PackIndex {
    sections: Vec<Section>,
}

impl PackIndex {
    pub(super) fn parse(pack: &str) -> Self {
        let mut sections = Vec::new();
        let mut current: Option<Section> = None;
        for line in pack.lines() {
            if let Some(path) = line.strip_prefix("## File: ") {
                if let Some(section) = current.take() {
                    sections.push(section);
                }
                current = Some(Section {
                    path: path.trim().to_owned(),
                    lines: Vec::new(),
                });
            } else if let Some(section) = current.as_mut() {
                section.lines.push(line.to_owned());
            }
        }
        if let Some(section) = current {
            sections.push(section);
        }
        Self { sections }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.sections.is_empty()
    }

    pub(super) fn contains_path_reference(&self, value: &str) -> bool {
        self.sections
            .iter()
            .any(|section| value.contains(&section.path))
    }

    pub(super) fn engine_source_revision(&self) -> Option<String> {
        let mut documents = std::collections::BTreeMap::new();
        for section in &self.sections {
            let path = format!("bin/engine/{}", section.path);
            if !crate::knowledge::is_engine_source_path(&path) {
                continue;
            }
            let Some(body) = section.source_text() else {
                return None;
            };
            if body.len() > crate::knowledge::MAX_FILE_BYTES {
                continue;
            }
            if documents.insert(path, body).is_some() {
                return None;
            }
        }
        if documents.is_empty() {
            return None;
        }
        Some(crate::knowledge::engine_source_revision_from_documents(
            documents
                .iter()
                .map(|(path, body)| (path.as_str(), body.as_str())),
        ))
    }

    pub(super) fn is_valid_read_call(&self, arguments: &str) -> bool {
        let Ok(args) = parse_arguments::<ReadSectionArgs>(arguments) else {
            return false;
        };
        let Some(section) = self
            .sections
            .iter()
            .find(|section| section.path == args.path)
        else {
            return false;
        };
        args.start_line > 0
            && args.line_count > 0
            && args.line_count <= MAX_READ_LINES
            && args.start_line <= section.lines.len()
    }

    fn list_files(&self, max_bytes: usize) -> String {
        let paths = self
            .sections
            .iter()
            .take(256)
            .map(|section| section.path.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        bounded_output(&paths, max_bytes)
    }

    fn search(&self, query: &str, max_bytes: usize) -> String {
        if query.len() > MAX_QUERY_BYTES {
            return "Search query is too long.".to_owned();
        }
        let terms = query
            .split(|character: char| !character.is_alphanumeric() && character != '_')
            .filter(|term| term.chars().count() > 1)
            .take(8)
            .map(str::to_lowercase)
            .collect::<Vec<_>>();
        if terms.is_empty() {
            return "Search query must contain at least one term.".to_owned();
        }

        let mut hits = Vec::new();
        for section in &self.sections {
            for (index, line) in section.lines.iter().enumerate() {
                let lowered = line.to_lowercase();
                let score = terms
                    .iter()
                    .filter(|term| lowered.contains(term.as_str()))
                    .count();
                if score > 0 {
                    hits.push((
                        score,
                        section.path.as_str(),
                        index + 1,
                        line.chars().take(500).collect::<String>(),
                    ));
                }
            }
        }
        hits.sort_by(|left, right| {
            right
                .0
                .cmp(&left.0)
                .then_with(|| left.1.cmp(right.1))
                .then_with(|| left.2.cmp(&right.2))
        });

        let mut output = String::new();
        for (score, path, line_number, line) in hits.into_iter().take(MAX_SEARCH_RESULTS) {
            let entry = format!("[score {score}] {path}:{line_number}\n{line}\n\n");
            if output.len().saturating_add(entry.len()) > max_bytes {
                break;
            }
            output.push_str(&entry);
        }
        if output.is_empty() {
            "No matching lines found.".to_owned()
        } else {
            output
        }
    }

    fn read_section(
        &self,
        path: &str,
        start_line: usize,
        line_count: usize,
        max_bytes: usize,
    ) -> String {
        let Some(section) = self.sections.iter().find(|section| section.path == path) else {
            return "Unknown path. Use list_engine_files to see valid paths.".to_owned();
        };
        if start_line == 0 || line_count == 0 || line_count > MAX_READ_LINES {
            return format!("Use start_line >= 1 and line_count between 1 and {MAX_READ_LINES}.");
        }

        let start = start_line.saturating_sub(1);
        if start >= section.lines.len() {
            return "start_line is past the end of this file section.".to_owned();
        }
        let mut output = String::new();
        for (index, line) in section
            .lines
            .iter()
            .enumerate()
            .skip(start)
            .take(line_count)
        {
            let entry = format!("{}: {}\n", index + 1, line);
            if output.len().saturating_add(entry.len()) > max_bytes {
                break;
            }
            output.push_str(&entry);
        }
        output
    }

    pub(super) fn run_tool(&self, name: &str, arguments: &str, max_bytes: usize) -> String {
        match name {
            "list_engine_files" => match parse_arguments::<EmptyArgs>(arguments) {
                Ok(_) => self.list_files(max_bytes),
                Err(message) => message,
            },
            "search_engine_architecture" => match parse_arguments::<SearchArgs>(arguments) {
                Ok(args) => self.search(&args.query, max_bytes),
                Err(message) => message,
            },
            "read_engine_architecture_section" => {
                match parse_arguments::<ReadSectionArgs>(arguments) {
                    Ok(args) => {
                        self.read_section(&args.path, args.start_line, args.line_count, max_bytes)
                    }
                    Err(message) => message,
                }
            }
            _ => "Unknown tool.".to_owned(),
        }
    }
}

impl Section {
    fn source_text(&self) -> Option<String> {
        let fence_length = self
            .lines
            .first()
            .map(|line| {
                line.trim_start()
                    .chars()
                    .take_while(|character| *character == '`')
                    .count()
            })
            .unwrap_or_default();
        if fence_length >= 3 {
            let closing_fence = "`".repeat(fence_length);
            if !self
                .lines
                .last()
                .is_some_and(|line| line.trim() == closing_fence)
            {
                return None;
            }
            return Some(self.lines[1..self.lines.len() - 1].join("\n"));
        }
        Some(self.lines.join("\n"))
    }
}

fn parse_arguments<T: for<'de> Deserialize<'de>>(arguments: &str) -> Result<T, String> {
    serde_json::from_str(arguments).map_err(|_| "Invalid JSON tool arguments.".to_owned())
}

fn bounded_output(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_owned();
    }
    let mut end = max_bytes.min(value.len());
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_owned()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyArgs {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchArgs {
    query: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadSectionArgs {
    path: String,
    start_line: usize,
    line_count: usize,
}

pub(super) fn definitions() -> Vec<openrouter_rs::types::Tool> {
    vec![
        openrouter_rs::types::Tool::new(
            "list_engine_files",
            "List paths in the current engine-repomix.md snapshot. This does not read code.",
            json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        ),
        openrouter_rs::types::Tool::new(
            "search_engine_architecture",
            "Search source text in the current engine-repomix.md snapshot. Returns a small set of matching lines with paths and line numbers.",
            json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "maxLength": MAX_QUERY_BYTES,
                        "description": "A concise set of relevant API or architecture terms."
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
        ),
        openrouter_rs::types::Tool::new(
            "read_engine_architecture_section",
            "Read a bounded line range from one exact path listed in the current engine-repomix.md snapshot. No other filesystem paths can be read.",
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "start_line": { "type": "integer", "minimum": 1 },
                    "line_count": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": MAX_READ_LINES
                    }
                },
                "required": ["path", "start_line", "line_count"],
                "additionalProperties": false
            }),
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    const PACK: &str = r#"
# File Summary
## File: src/indicators/catalog.ts
export function createIndicators() {}
const values = candles.map((bar) => bar.close);
## File: src/strategy/strategy.ts
export interface Strategy {}
"#;

    #[test]
    fn tools_list_search_and_read_only_pack_sections() {
        let index = PackIndex::parse(PACK);
        assert_eq!(
            index.run_tool("list_engine_files", "{}", 200),
            "src/indicators/catalog.ts\nsrc/strategy/strategy.ts"
        );
        let search = index.run_tool(
            "search_engine_architecture",
            r#"{"query":"candles close"}"#,
            1024,
        );
        assert!(search.contains("src/indicators/catalog.ts:2"));
        assert!(search.contains("candles.map"));
        let section = index.run_tool(
            "read_engine_architecture_section",
            r#"{"path":"src/strategy/strategy.ts","start_line":1,"line_count":1}"#,
            1024,
        );
        assert!(section.contains("export interface Strategy"));
    }

    #[test]
    fn engine_source_revision_uses_packed_source_contents() {
        let pack = r#"
## File: src/strategy/strategy.ts
````typescript
export interface Strategy {}
````
## File: src/indicators/catalog.ts
````typescript
export function createIndicators() {}
````
"#;
        let index = PackIndex::parse(pack);
        let expected = crate::knowledge::engine_source_revision_from_documents([
            (
                "bin/engine/src/strategy/strategy.ts",
                "export interface Strategy {}\n",
            ),
            (
                "bin/engine/src/indicators/catalog.ts",
                "export function createIndicators() {}\n",
            ),
        ]);
        assert_eq!(index.engine_source_revision(), Some(expected));
    }

    #[test]
    fn read_tool_rejects_paths_outside_the_pack_and_unbounded_ranges() {
        let index = PackIndex::parse(PACK);
        assert!(
            index
                .run_tool(
                    "read_engine_architecture_section",
                    r#"{"path":"../../secrets","start_line":1,"line_count":1}"#,
                    1024
                )
                .contains("Unknown path")
        );
        assert!(
            index
                .run_tool(
                    "read_engine_architecture_section",
                    r#"{"path":"src/strategy/strategy.ts","start_line":1,"line_count":100000}"#,
                    1024
                )
                .contains("line_count")
        );
    }

    #[test]
    fn tool_arguments_reject_unexpected_fields() {
        let index = PackIndex::parse(PACK);
        let result = index.run_tool(
            "search_engine_architecture",
            r#"{"query":"strategy","path":"/etc/passwd"}"#,
            1024,
        );
        assert!(result.contains("Invalid JSON"));
    }
}
