// DeepL translation of selected text, with the user's API key (free keys end
// in ":fx" and go to the free host). Google is called from the page itself
// (translate.ts): it turns away this HTTP client but not the webview.

use crate::{http_client, policy_blocks, store};

pub const DEEPL_KEY_NAME: &str = "deepl_api_key";

#[derive(serde::Serialize)]
pub struct Translation {
    text: String,
    from: String, // detected source language, lower case ("en", "ja", ...)
}

#[tauri::command]
pub async fn translate(text: String, into: String) -> Result<Translation, String> {
    if policy_blocks("translate") {
        return Err("translate:policy".into());
    }
    let text: String = text.chars().take(5000).collect();
    if text.trim().is_empty() {
        return Err("translate:empty".into());
    }
    deepl(&http_client(false)?, &text, &into).await
}

async fn deepl(client: &reqwest::Client, text: &str, into: &str) -> Result<Translation, String> {
    let key = store::secret_get(DEEPL_KEY_NAME).ok_or("translate:no_key")?;
    let host = if key.ends_with(":fx") {
        "api-free.deepl.com"
    } else {
        "api.deepl.com"
    };
    let target = match into {
        "en" => "EN-US".to_string(),
        "pt" => "PT-BR".to_string(),
        "zh" | "zh-cn" => "ZH-HANS".to_string(),
        l => l.to_ascii_uppercase(),
    };
    let resp = client
        .post(format!("https://{host}/v2/translate"))
        .header("Authorization", format!("DeepL-Auth-Key {key}"))
        .json(&serde_json::json!({ "text": [text], "target_lang": target }))
        .send()
        .await
        .map_err(|e| {
            crate::log::line(&format!("translate request error: {e}"));
            "translate:network".to_string()
        })?;
    let status = resp.status().as_u16();
    if status == 401 || status == 403 {
        return Err("translate:auth".into());
    }
    if status == 456 {
        return Err("translate:quota".into());
    }
    if !resp.status().is_success() {
        crate::log::line(&format!("translate deepl HTTP {status}"));
        return Err("translate:service".into());
    }
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|_| "translate:service".to_string())?;
    let t = &v["translations"][0];
    Ok(Translation {
        text: t["text"].as_str().unwrap_or("").to_string(),
        from: t["detected_source_language"]
            .as_str()
            .unwrap_or("")
            .to_ascii_lowercase(),
    })
}
