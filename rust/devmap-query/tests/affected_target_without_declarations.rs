//! A changed Markdown file beside changed code is not a hole in the answer.
//!
//! Waylode's Verify asks `affected` for every changed path. `README.md` has no
//! symbol, so it matched no traversal start and the whole answer came back as
//! incomplete, which is a verdict that can never be a pass.

use devmap_extract::extract_file;
use devmap_extract::model::Extraction;
use devmap_query::{AffectedTestsReport, ResolutionAvailability, StoreQueryEngine};
use devmap_resolve::Resolver;
use devmap_store::{GenerationWriteOpts, Store};

const SKIPPED: &str = "matched no indexed traversal start";

fn ask(targets: &[&str]) -> AffectedTestsReport {
    let files = [
        (
            "ledger.py",
            "def ledger_total(rows):\n    return sum(rows)\n",
        ),
        (
            "test_ledger.py",
            "from ledger import ledger_total\n\n\n\
             def test_sums():\n    assert ledger_total([1]) == 1\n",
        ),
        ("README.md", "# Ledger\n\nAdds up rows.\n"),
        ("broken.py", "%%% ((( not python\n"),
    ];
    let extractions: Vec<Extraction> = files
        .iter()
        .map(|(path, source)| extract_file(path, source))
        .collect();
    let mut resolver = Resolver::new();
    resolver.index_extractions(&extractions);
    let resolution = resolver.resolve_all(&extractions).unwrap();
    let analysis = devmap_analyze::analyze(&extractions, &resolution);
    let store = Store::open_in_memory().unwrap();
    store
        .save_generation_with_opts(
            &extractions,
            &resolution,
            &analysis,
            GenerationWriteOpts::default(),
        )
        .unwrap();
    let targets: Vec<String> = targets.iter().map(ToString::to_string).collect();
    let engine = StoreQueryEngine::new(&store);
    let report = engine.affected_tests(&targets, 20_000, 0.0, 6);
    report.unwrap()
}

fn skipped(report: &AffectedTestsReport) -> Option<&str> {
    report
        .tests
        .walk_incomplete
        .as_deref()
        .filter(|note| note.contains(SKIPPED))
}

#[test]
fn a_markdown_file_beside_code_leaves_the_answer_complete() {
    let report = ask(&["ledger.py", "README.md"]);
    assert_eq!(report.tests.items.len(), 1, "{report:#?}");
    assert_eq!(
        report.tests.walk_incomplete,
        ask(&["ledger.py"]).tests.walk_incomplete
    );
    assert_eq!(skipped(&report), None, "{report:#?}");
    // Still named, so a reader sees what had no start.
    assert_eq!(report.blast_radius.unmatched_targets, ["README.md"]);
}

#[test]
fn a_change_of_markdown_alone_reaches_no_test_and_says_so() {
    let report = ask(&["README.md"]);
    assert!(report.tests.items.is_empty());
    assert!(
        matches!(report.tests.resolution, ResolutionAvailability::Available),
        "{report:#?}"
    );
}

#[test]
fn code_that_could_not_be_read_and_a_path_not_indexed_are_still_gaps() {
    for missing in ["broken.py", "gone.py", "gone.md"] {
        let report = ask(&["ledger.py", "README.md", missing]);
        assert!(
            skipped(&report).is_some_and(|note| note.contains("1 target(s)")),
            "{missing}: {report:#?}"
        );
    }
}
