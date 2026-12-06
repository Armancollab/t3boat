//! Desired harness configuration. Only metadata can be serialized to the catalog.
use crate::store::write_private;
use anyhow::{Result, anyhow, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fmt,
    path::{Path, PathBuf},
    sync::Mutex,
};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    AnthropicCompatible,
    OpenaiCompatible,
}

impl Kind {
    pub fn instance(self) -> &'static str {
        match self {
            Self::AnthropicCompatible => "claudeAgent",
            Self::OpenaiCompatible => "codex",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Model {
    pub slug: String,
    pub name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: Kind,
    pub base_url: String,
    #[serde(default)]
    pub models: Vec<Model>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Credentials {
    pub api_key: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

impl fmt::Debug for Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}

impl Profile {
    fn validate(&self, c: &Credentials) -> Result<()> {
        let u = url::Url::parse(&self.base_url).map_err(|_| anyhow!("Invalid provider URL"))?;
        ensure!(
            self.base_url.len() <= 4096
                && !self.base_url.contains(char::is_control)
                && u.scheme() == "https"
                && u.has_host()
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none(),
            "Use an HTTPS base URL without embedded credentials, query or fragment"
        );
        ensure!(
            !self.name.trim().is_empty()
                && self.name.len() <= 80
                && !self.name.contains(char::is_control),
            "Invalid profile name"
        );
        ensure!(
            self.models.len() <= 128
                && self.models.iter().all(|m| !m.slug.trim().is_empty()
                    && m.slug.len() <= 256
                    && !m.slug.contains(char::is_control)
                    && m.name.as_ref().is_none_or(|n| !n.trim().is_empty()
                        && n.len() <= 128
                        && !n.contains(char::is_control))),
            "Invalid model list"
        );
        let header_value = |v: &str| {
            !v.trim().is_empty() && v.len() <= 4096 && v.bytes().all(|b| (32..127).contains(&b))
        };
        ensure!(header_value(&c.api_key), "Invalid API key");
        ensure!(
            c.headers.len() <= 16
                && c.headers.iter().all(|(k, v)| {
                    reqwest::header::HeaderName::from_bytes(k.as_bytes()).is_ok()
                        && k.len() <= 100
                        && header_value(v)
                        && !matches!(
                            k.to_ascii_lowercase().as_str(),
                            "host"
                                | "authorization"
                                | "x-api-key"
                                | "content-length"
                                | "transfer-encoding"
                                | "connection"
                                | "content-type"
                                | "anthropic-version"
                        )
                }),
            "Invalid or reserved extra header"
        );
        // Windows Generic Credentials have a platform-specific blob size limit.
        #[cfg(windows)]
        ensure!(
            serde_json::to_vec(c)?.len() <= 2560,
            "Credential exceeds the keychain item size"
        );
        Ok(())
    }
}

type Routes = BTreeMap<Kind, String>;

#[derive(Clone, Default, Debug, Serialize, Deserialize)]
pub struct Catalog {
    pub profiles: BTreeMap<String, Profile>,
    pub global: Routes,
    pub machines: BTreeMap<String, Routes>,
}

impl Catalog {
    pub fn routes(&self, machine: &str) -> Routes {
        let mut result = self.global.clone();
        if let Some(overrides) = self.machines.get(machine) {
            result.extend(overrides.clone());
        }
        result
    }
}

pub struct Providers {
    path: PathBuf,
    catalog: Mutex<Catalog>,
}

fn entry(id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("dev.t3boat.app.providers", id)
        .map_err(|_| anyhow!("OS keychain unavailable"))
}

impl Providers {
    pub fn load(dir: &Path) -> Result<Self> {
        let path = dir.join("providers.json");
        let catalog = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Catalog::default(),
            Err(e) => return Err(e.into()),
        };
        Ok(Self {
            path,
            catalog: Mutex::new(catalog),
        })
    }

    pub fn list(&self) -> Catalog {
        self.catalog.lock().unwrap().clone()
    }

    fn change<T>(&self, edit: impl FnOnce(&mut Catalog) -> Result<T>) -> Result<T> {
        let mut guard = self.catalog.lock().unwrap();
        let mut next = guard.clone();
        let result = edit(&mut next)?;
        write_private(&self.path, &serde_json::to_vec_pretty(&next)?)?;
        *guard = next;
        Ok(result)
    }

    pub fn add(&self, profile: Profile, credentials: Credentials) -> Result<()> {
        profile.validate(&credentials)?;
        let id = crate::proxy::auth::random_token();
        let key = entry(&id)?;
        let value = serde_json::to_vec(&credentials)?;
        key.set_secret(&value)
            .map_err(|_| anyhow!("Could not save credentials in the OS keychain"))?;
        let result = self.change(|c| {
            ensure!(
                !c.profiles.values().any(|p| p.name == profile.name),
                "Profile name already exists"
            );
            c.profiles.insert(id, profile);
            Ok(())
        });
        if result.is_err() {
            let _ = key.delete_credential();
        }
        result
    }

    pub fn credentials(id: &str) -> Result<Credentials> {
        let s = entry(id)?
            .get_secret()
            .map_err(|_| anyhow!("Unlock the OS keychain to read this profile"))?;
        serde_json::from_slice(&s).map_err(|_| anyhow!("Unreadable provider credential"))
    }

    pub fn assign(&self, id: &str, machine: Option<&str>) -> Result<()> {
        self.change(|c| {
            let kind = c
                .profiles
                .get(id)
                .ok_or_else(|| anyhow!("Unknown provider"))?
                .kind;
            if let Some(m) = machine {
                c.machines
                    .entry(m.into())
                    .or_default()
                    .insert(kind, id.into());
            } else {
                c.global.insert(kind, id.into());
                for routes in c.machines.values_mut() {
                    routes.remove(&kind);
                }
            }
            Ok(())
        })
    }

    pub fn remove(&self, id: &str) -> Result<()> {
        let key = entry(id)?;
        self.change(|c| {
            if c.profiles.remove(id).is_none() {
                bail!("Unknown provider");
            }
            c.global.retain(|_, v| v != id);
            for r in c.machines.values_mut() {
                r.retain(|_, v| v != id);
            }
            Ok(())
        })?;
        match key.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(anyhow!(
                "Profile removed. Delete its remaining dev.t3boat.app.providers item from the OS keychain: {id}"
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires an unlocked OS credential store"]
    fn native_keychain_round_trip() {
        let dir = std::env::temp_dir().join(crate::proxy::auth::random_token());
        let store = Providers::load(&dir).unwrap();
        let profile = Profile {
            name: "fixture".into(),
            kind: Kind::OpenaiCompatible,
            base_url: "https://example.invalid/v1".into(),
            models: vec![],
        };
        let secret = Credentials {
            api_key: "fixture-key-canary".into(),
            headers: BTreeMap::from([("X-Test".into(), "fixture-header-canary".into())]),
        };
        store.add(profile, secret).unwrap();
        let catalog = Providers::load(&dir).unwrap().list();
        let id = catalog.profiles.keys().next().unwrap();
        let credentials = Providers::credentials(id).unwrap();
        assert_eq!(credentials.api_key, "fixture-key-canary");
        assert_eq!(credentials.headers["X-Test"], "fixture-header-canary");
        assert!(
            !std::fs::read_to_string(dir.join("providers.json"))
                .unwrap()
                .contains("canary")
        );
        assert!(!serde_json::to_string(&catalog).unwrap().contains("canary"));
        store.remove(id).unwrap();
        assert!(Providers::credentials(id).is_err());
        assert!(Providers::load(&dir).unwrap().list().profiles.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn assignments_survive_reload_and_global_replaces_overrides() {
        let dir = std::env::temp_dir().join(crate::proxy::auth::random_token());
        let store = Providers::load(&dir).unwrap();
        let profile = Profile {
            name: "first".into(),
            kind: Kind::OpenaiCompatible,
            base_url: "https://example.com/v1".into(),
            models: vec![],
        };
        let secret = Credentials {
            api_key: "key-canary".into(),
            headers: BTreeMap::from([("X-Custom".into(), "header-canary".into())]),
        };
        profile.validate(&secret).unwrap();
        assert_eq!(format!("{secret:?}"), "[redacted]");
        store
            .change(|c| {
                c.profiles.insert("a".into(), profile.clone());
                c.profiles.insert("b".into(), profile.clone());
                Ok(())
            })
            .unwrap();
        store.assign("a", None).unwrap();
        store.assign("b", Some("host")).unwrap();
        assert_eq!(
            Providers::load(&dir).unwrap().list().routes("host")[&profile.kind],
            "b"
        );
        assert_eq!(store.list().routes("new")[&profile.kind], "a");
        store.assign("a", None).unwrap();
        assert_eq!(store.list().routes("host")[&profile.kind], "a");
        let saved = std::fs::read_to_string(dir.join("providers.json")).unwrap();
        assert!(!saved.contains("canary"));
        let mut invalid = profile;
        invalid.base_url = "https://user:pass@example.com/path".into();
        assert!(invalid.validate(&secret).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
