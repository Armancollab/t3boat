use super::{MachineRuntime, WatchdogStatus};
use crate::providers::Providers;
use crate::proxy::upstream;
use anyhow::{Result, anyhow, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};

impl MachineRuntime {
    pub(super) async fn sync_profiles(&self, observed: Option<&WatchdogStatus>) -> Result<()> {
        let _guard = self.provider_sync.lock().await;
        let catalog = self.shared.providers.list();
        let routes = catalog.routes(&self.id());
        let desired: BTreeMap<_, _> = routes
            .iter()
            .map(|(kind, id)| (kind.instance().to_owned(), id.clone()))
            .collect();
        if observed.is_some_and(|s| s.provider_routes == desired) {
            if !desired.is_empty() && self.record().provider_routes.as_ref() != Some(&desired) {
                self.update_record(|r| r.provider_routes = Some(desired));
            }
            return Ok(());
        }
        let mut body = serde_json::Map::new();
        for (kind, id) in routes {
            let p = catalog
                .profiles
                .get(&id)
                .ok_or_else(|| anyhow!("Assigned profile is missing"))?;
            body.insert(
                kind.instance().into(),
                json!({"id":id, "profile":p, "credentials": Providers::credentials(&id)?}),
            );
        }
        let status: WatchdogStatus = self
            .provider_request("/providers", Value::Object(body))
            .await?
            .json()
            .await
            .map_err(|_| anyhow!("Watchdog returned an invalid provider acknowledgment"))?;
        ensure!(
            status.provider_routes == desired,
            "Watchdog did not confirm the profile assignment"
        );
        if self.record().provider_routes.as_ref() != Some(&desired) {
            self.update_record(|r| r.provider_routes = Some(desired));
        }
        *self.watchdog.lock().unwrap() = Some(status);
        self.shared.changed();
        if let Ok(v) = upstream::call(
            &self.upstream_url(),
            &self.upstream_token(),
            "server.refreshProviders",
            json!({}),
        )
        .await
        {
            self.cache.lock().unwrap().fold_providers(&v["providers"]);
            self.save_cache();
        }
        Ok(())
    }

    pub async fn apply_profiles(&self) -> Result<()> {
        self.ensure_awake("provider configuration").await?;
        self.prepare_profiles().await
    }

    pub async fn test_profile(&self, id: &str, model: Option<&str>) -> Result<String> {
        let catalog = self.shared.providers.list();
        let profile = catalog
            .profiles
            .get(id)
            .ok_or_else(|| anyhow!("Unknown provider"))?;
        let credentials = Providers::credentials(id)?;
        self.ensure_awake("a provider connection test").await?;
        self.provider_status().await?;
        let body = json!({ "profile":profile, "credentials":credentials, "model":model });
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Probe {
            status: Option<u16>,
            latency_ms: Option<u64>,
            error: Option<String>,
        }
        let p: Probe = self
            .provider_request("/providers/test", body)
            .await?
            .json()
            .await
            .map_err(|_| anyhow!("Watchdog returned an invalid test result"))?;
        let message = match p.error.as_deref() {
            None if p.status.is_some_and(|s| (200..300).contains(&s)) => "Completion received",
            Some("Choose a model for the one-token test") => {
                "Choose a model for the one-token test"
            }
            Some("Gateway rejected the completion") => "Gateway rejected the completion",
            Some("Endpoint timed out") => "Endpoint timed out",
            Some("Unexpected completion format") => "Unexpected completion format",
            _ => "Endpoint unavailable or invalid response",
        };
        let result = format!(
            "{message}{}{}",
            p.status.map(|s| format!(" (HTTP {s})")).unwrap_or_default(),
            p.latency_ms
                .map(|ms| format!(" in {ms} ms"))
                .unwrap_or_default()
        );
        ensure!(
            p.error.is_none() && p.status.is_some_and(|s| (200..300).contains(&s)),
            "{result}"
        );
        Ok(result)
    }

    async fn provider_request(&self, path: &str, body: Value) -> Result<reqwest::Response> {
        let r = self.record();
        ensure!(
            url::Url::parse(&r.watchdog_url).is_ok_and(|u| u.scheme() == "https"),
            "Provider delivery requires an HTTPS watchdog"
        );
        let response = self
            .shared
            .http
            .post(format!("{}{path}", r.watchdog_url.trim_end_matches('/')))
            .bearer_auth(r.watchdog_secret)
            .json(&body)
            .timeout(Duration::from_secs(27))
            .send()
            .await
            .map_err(|_| anyhow!("Could not reach the machine watchdog"))?;
        ensure!(
            response.status().is_success(),
            "Watchdog HTTP {}. Check the machine's provision revision, runtime tmpfs and custom binary or endpoint settings",
            response.status().as_u16()
        );
        Ok(response)
    }

    async fn provider_status(&self) -> Result<WatchdogStatus> {
        let status = self.watchdog_get("/status").await?;
        if self.record().provision_revision == super::provision::revision() {
            return Ok(status);
        }
        ensure!(
            status.phase == super::WatchdogPhase::Active
                && !status.saving
                && !status.agents_unknown,
            "Provider support will install when the watchdog can safely update"
        );
        self.upgrade(None).await?;
        self.watchdog_get("/status").await
    }

    pub(crate) async fn prepare_profiles(&self) -> Result<()> {
        if self.record().provider_routes.is_some()
            || !self.shared.providers.list().routes(&self.id()).is_empty()
        {
            let status = self.provider_status().await?;
            self.sync_profiles(Some(&status)).await?;
        }
        Ok(())
    }
}
