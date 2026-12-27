//! Read-only crosswalk for imported libraries. Never rewrite historical cuts or asset pins.
use super::*;

#[derive(Deserialize)]
struct CutLink {
    source: String,
    receipt: String,
    current: String,
    start: i64,
    end: i64,
}

impl CutLink {
    fn covers(&self, source: &str, from: i64, to: i64) -> bool {
        self.source == source && self.start <= from && from < to && to <= self.end
    }
}

#[derive(Deserialize)]
struct Reference {
    id: String,
    canonical: String,
    title: String,
}

#[derive(Deserialize)]
struct Duplicate {
    id: String,
    revision: u64,
    canonical: String,
}

#[derive(Default)]
pub(super) struct Library {
    cuts: BTreeMap<String, CutLink>,
    references: BTreeMap<String, Reference>,
    templates: BTreeMap<(String, u64), String>,
}

impl Library {
    pub(super) fn load(db: &Connection) -> Result<Self> {
        Ok(Self {
            cuts: store::list::<CutLink>(db, "legacy_cut_link_v1")?
                .into_iter()
                .map(|row| (row.receipt.clone(), row))
                .collect(),
            references: store::list::<Reference>(db, "legacy_reference_view_v1")?
                .into_iter()
                .map(|row| (row.id.clone(), row))
                .collect(),
            templates: store::list::<Duplicate>(db, "legacy_template_alias_v1")?
                .into_iter()
                .map(|row| ((row.id, row.revision), row.canonical))
                .collect(),
        })
    }

    pub(super) fn receipt(&self, source: &str, receipt: &str, from: i64, to: i64) -> Option<&str> {
        self.cuts
            .get(receipt)
            .filter(|row| row.covers(source, from, to))
            .map(|row| row.current.as_str())
    }

    pub(super) fn reference<'a>(&'a self, id: &'a str) -> &'a str {
        self.references
            .get(id)
            .map_or(id, |row| row.canonical.as_str())
    }

    pub(super) fn title(&self, id: &str) -> Option<&str> {
        self.references.get(id).map(|row| row.title.as_str())
    }

    pub(super) fn duplicate(&self, id: &str, revision: u64) -> Option<&str> {
        self.templates
            .get(&(id.to_owned(), revision))
            .map(String::as_str)
    }

    pub(super) fn display_pin(&self, mut pin: Pin) -> Pin {
        if let Some(alias) = self.duplicate(&pin.id, pin.revision) {
            pin.id = alias.to_owned();
        }
        pin
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crosswalk_only_resolves_cuts_inside_the_same_source_and_window() {
        let mut lib = Library::default();
        lib.cuts.insert(
            "prior".into(),
            CutLink {
                source: "original".into(),
                receipt: "prior".into(),
                current: "now".into(),
                start: 10,
                end: 70,
            },
        );
        assert_eq!(lib.receipt("original", "prior", 10, 70), Some("now"));
        for (source, id, a, b) in [
            ("other", "prior", 10, 70),
            ("original", "other", 10, 70),
            ("original", "prior", 9, 70),
            ("original", "prior", 10, 71),
            ("original", "prior", 30, 30),
            ("original", "prior", 50, 30),
        ] {
            assert_eq!(lib.receipt(source, id, a, b), None);
        }
    }

    #[test]
    fn grouping_for_display_never_redirects_other_revisions() {
        let mut lib = Library::default();
        lib.templates.insert(("prior".into(), 1), "main".into());
        let pin = Pin {
            id: "prior".into(),
            revision: 1,
        };
        assert_eq!(lib.display_pin(pin.clone()).id, "main");
        assert_eq!(pin.id, "prior");
        assert_eq!(
            lib.display_pin(Pin {
                id: pin.id,
                revision: 2
            })
            .id,
            "prior"
        );
        assert_eq!(lib.reference("unrelated"), "unrelated");
    }
}
