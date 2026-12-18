use serde_json::{Value, json};
use warp::reply::Response;

use super::super::DirectState;
use super::super::sc::{SC_API, fetch_me, id_of};
use super::Ctx;
use super::common::*;
use super::normalize::*;

pub async fn route(ctx: &Ctx) -> Result<Response, warp::Rejection> {
    let s = &ctx.state;
    let q = &ctx.q;
    let token = &ctx.token;
    let body = &ctx.body;
    let p: Vec<&str> = ctx.segs.iter().map(String::as_str).collect();
    let resp = match (ctx.method.as_str(), p.as_slice()) {
        ("GET", ["playlists"]) => {
            let store = s.store_for(ctx.owner).await;
            let store = store.lock().await;
            let items = store.playlists.clone();
            ok(page(items, 0, 50, false))
        }
        ("POST", ["playlists"]) => {
            let b = body_json(&body);
            let input = b.get("playlist").cloned().unwrap_or(b);
            let me = match token.as_deref() {
                Some(t) => fetch_me(s, t).await.ok(),
                None => None,
            };
            let title = input
                .get("title")
                .cloned()
                .unwrap_or(json!("Untitled playlist"));
            let sharing = input.get("sharing").cloned().unwrap_or(json!("private"));
            let track_ids: Vec<u64> = input
                .get("tracks")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|r| r.get("urn").and_then(Value::as_str))
                        .filter_map(|u| id_of(u).parse::<u64>().ok())
                        .collect()
                })
                .unwrap_or_default();
            // The local copy is written before the remote create and stays the
            // only record when that write fails (DataDome, timeout, id
            // extraction), so it has to carry the selected tracks. Only their
            // urns arrive from the dialog; hydrate them into full track objects.
            let mut initial_tracks: Vec<Value> = input
                .get("tracks")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            initial_tracks.retain(|r| r.get("urn").and_then(Value::as_str).is_some());
            if !initial_tracks.is_empty() {
                hydrate_track_stubs(s, token.as_deref(), &mut initial_tracks).await;
            }
            let user = me
                .as_ref()
                .map(|u| {
                    json!({
                        "id": u.get("id").cloned().unwrap_or(Value::Null),
                        "urn": u.get("urn").cloned().unwrap_or(Value::Null),
                        "username": u.get("username").cloned().unwrap_or(Value::Null),
                        "avatar_url": u.get("avatar_url").cloned().unwrap_or(Value::Null),
                        "permalink_url": u.get("permalink_url").cloned().unwrap_or(Value::Null),
                    })
                })
                .unwrap_or(Value::Null);
            let Some(t) = token.as_deref() else {
                // No account: a local playlist is the only meaningful result.
                let store = s.store_for(ctx.owner).await;
                let mut store = store.lock().await;
                let urn = store.next_local_playlist_urn();
                let playlist = json!({
                    "id": urn.rsplit(':').next().and_then(|n| n.parse::<u64>().ok()).unwrap_or(0),
                    "urn": urn.clone(),
                    "title": title.clone(),
                    "description": input.get("description").cloned().unwrap_or(Value::Null),
                    "genre": input.get("genre").cloned().unwrap_or(json!("")),
                    "tag_list": input.get("tag_list").cloned().unwrap_or(json!("")),
                    "sharing": sharing.clone(),
                    "duration": 0,
                    "artwork_url": Value::Null,
                    "track_count": initial_tracks.len(),
                    "created_at": chrono::Utc::now().to_rfc3339(),
                    "last_modified": chrono::Utc::now().to_rfc3339(),
                    "playlist_type": "playlist",
                    "user_favorite": false,
                    "tracks": initial_tracks.clone(),
                    "user": user.clone(),
                    "local": true,
                });
                store.upsert_playlist(playlist.clone());
                return Ok(ok(playlist));
            };

            // Create on SoundCloud first. The old flow wrote a local copy before
            // the remote create and kept it when that failed, leaving a playlist
            // on this device that SoundCloud had never seen.
            let cid = match s.client_id().await {
                Ok(cid) => cid,
                Err(e) => return Ok(err(502, &format!("SoundCloud unreachable: {e}"))),
            };
            let payload = json!({
                "playlist": {
                    "title": title.clone(),
                    "sharing": sharing.clone(),
                    "tracks": track_ids,
                }
            });
            let url = format!("{SC_API}/playlists?client_id={cid}");
            let extract = "(function(s){try{return String((JSON.parse(s)||{}).id||'');}catch(e){return '';}})";
            let outcome = match super::super::webview::execute_with(
                &s.app,
                Some(t),
                "POST",
                &url,
                Some(&payload),
                Some(extract),
                true,
            )
            .await
            {
                Ok(o) => o,
                Err(e) => return Ok(err(502, &format!("SoundCloud unreachable: {e}"))),
            };
            if !(200..300).contains(&outcome.status) {
                eprintln!(
                    "[playlists] create -> {} captcha={}",
                    outcome.status,
                    outcome.captcha.is_some()
                );
                return Ok(err(
                    502,
                    "SoundCloud rejected the playlist; nothing was created",
                ));
            }
            let Ok(id) = outcome.payload.trim().parse::<u64>() else {
                eprintln!(
                    "[playlists] create returned no id: {}",
                    outcome.payload.chars().take(200).collect::<String>()
                );
                return Ok(err(
                    502,
                    "SoundCloud created the playlist but returned no id; check soundcloud.com",
                ));
            };

            // Prefer the server's copy; fall back to the request payload when the
            // detail read fails, so a successful create is recorded with its id.
            let detail = match s.sc_get_opt(&format!("/playlists/{id}"), Some(t)).await {
                Some(v) => normalize_urn(v),
                None => json!({
                    "id": id,
                    "urn": format!("soundcloud:playlists:{id}"),
                    "title": title,
                    "description": input.get("description").cloned().unwrap_or(Value::Null),
                    "genre": input.get("genre").cloned().unwrap_or(json!("")),
                    "tag_list": input.get("tag_list").cloned().unwrap_or(json!("")),
                    "sharing": sharing,
                    "duration": 0,
                    "artwork_url": Value::Null,
                    "track_count": initial_tracks.len(),
                    "created_at": chrono::Utc::now().to_rfc3339(),
                    "last_modified": chrono::Utc::now().to_rfc3339(),
                    "playlist_type": "playlist",
                    "user_favorite": false,
                    "tracks": initial_tracks,
                    "user": user,
                    "local": false,
                }),
            };
            s.store_for(ctx.owner)
                .await
                .lock()
                .await
                .upsert_playlist(detail.clone());
            ok(detail)
        }
        ("GET", ["playlists", urn]) => {
            {
                let store = s.store_for(ctx.owner).await;
                let store = store.lock().await;
                if store.is_deleted_playlist(urn) {
                    return Ok(err(404, "playlist deleted"));
                }
            }
            // System mixes (Trending by genre, Daily Drops, …) live under their
            // own endpoint — the playlist page opens them like any other set.
            if urn.starts_with("soundcloud:system-playlists:") {
                let enc = urlencoding::encode(urn);
                return match s
                    .sc_get(&format!("/system-playlists/{enc}"), token.as_deref())
                    .await
                {
                    Ok((status, mut v)) if (200..300).contains(&status) => {
                        if let Some(slot) = v.get_mut("tracks").and_then(Value::as_array_mut) {
                            let mut list = std::mem::take(slot);
                            hydrate_track_stubs(s, token.as_deref(), &mut list).await;
                            *slot = list;
                        }
                        // `normalize_deep` mirrors calculated_artwork_url into
                        // artwork_url — system playlists only carry the former.
                        Ok(json_resp(status, &normalize_deep(v)))
                    }
                    Ok((status, v)) => Ok(json_resp(status, &v)),
                    Err(e) => Ok(err(502, &e)),
                };
            }
            if let Some(local) = repaired_local_playlist(s, ctx.owner, token.as_deref(), urn).await
            {
                return Ok(ok(local));
            }
            let id = id_of(urn);
            match s
                .sc_get(&format!("/playlists/{id}"), token.as_deref())
                .await
            {
                Ok((status, mut v)) if (200..300).contains(&status) => {
                    if let Some(slot) = v.get_mut("tracks").and_then(Value::as_array_mut) {
                        let mut list = std::mem::take(slot);
                        hydrate_track_stubs(s, token.as_deref(), &mut list).await;
                        *slot = list;
                    }
                    json_resp(status, &normalize_urn(v))
                }
                Ok((status, v)) => json_resp(status, &v),
                Err(e) => err(502, &e),
            }
        }
        ("GET", ["playlists", urn, "tracks"]) => {
            let limit = q_u64(&q, "limit", 200);
            let page_no = q_u64(&q, "page", 0);
            let offset = page_no * limit;
            // System mixes: their tracks ride the system-playlist payload.
            if urn.starts_with("soundcloud:system-playlists:") {
                let enc = urlencoding::encode(urn);
                let v = match s
                    .sc_get(&format!("/system-playlists/{enc}"), token.as_deref())
                    .await
                {
                    Ok((status, v)) if (200..300).contains(&status) => v,
                    Ok((status, v)) => return Ok(json_resp(status, &v)),
                    Err(e) => return Ok(err(502, &e)),
                };
                let mut all = v
                    .get("tracks")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                hydrate_track_stubs(s, token.as_deref(), &mut all).await;
                let total = all.len() as u64;
                let slice: Vec<Value> = all
                    .into_iter()
                    .skip(offset as usize)
                    .take(limit as usize)
                    .map(normalize_urn)
                    .collect();
                let has_more = offset + (slice.len() as u64) < total;
                return Ok(ok(page(slice, page_no, limit, has_more)));
            }
            let local = repaired_local_playlist(s, ctx.owner, token.as_deref(), urn).await;
            if let Some(local) = local {
                let all: Vec<Value> = local
                    .get("tracks")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let total = all.len() as u64;
                let slice: Vec<Value> = all
                    .into_iter()
                    .skip(offset as usize)
                    .take(limit as usize)
                    .collect();
                let has_more = offset + (slice.len() as u64) < total;
                return Ok(ok(page(slice, page_no, limit, has_more)));
            }
            let id = id_of(urn);
            // SoundCloud dropped `/playlists/{id}/tracks`; the playlist detail
            // already carries the full track objects, so paginate those.
            // A non-2xx answer must not become an empty "success" page (the
            // frontend caches it cold).
            match s
                .sc_get(&format!("/playlists/{id}"), token.as_deref())
                .await
            {
                Ok((status, v)) if (200..300).contains(&status) => {
                    let mut all = v
                        .get("tracks")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    hydrate_track_stubs(s, token.as_deref(), &mut all).await;
                    let total = all.len() as u64;
                    let slice: Vec<Value> = all
                        .into_iter()
                        .skip(offset as usize)
                        .take(limit as usize)
                        .map(normalize_urn)
                        .collect();
                    let has_more = offset + (slice.len() as u64) < total;
                    ok(page(slice, page_no, limit, has_more))
                }
                Ok((status, v)) => return Ok(json_resp(status, &v)),
                Err(e) => err(502, &e),
            }
        }
        ("PUT", ["playlists", urn]) | ("PUT", ["playlists", urn, "tracks"]) => {
            let b = body_json(&body);
            let input = b.get("playlist").cloned().unwrap_or(b);
            let is_sc = urn.starts_with("soundcloud:playlists:");
            // Mirror only the fields SoundCloud accepts as an update; the client
            // may send a whole playlist object and id/urn/local must not go out.
            let mut update = serde_json::Map::new();
            for key in ["title", "description", "genre", "tag_list", "sharing"] {
                if let Some(v) = input.get(key) {
                    update.insert(key.to_string(), v.clone());
                }
            }
            let track_ids: Option<Vec<u64>> =
                input.get("tracks").and_then(Value::as_array).map(|refs| {
                    refs.iter()
                        .filter_map(|r| {
                            r.get("id").and_then(Value::as_u64).or_else(|| {
                                r.get("urn")
                                    .and_then(Value::as_str)
                                    .and_then(|u| id_of(u).parse::<u64>().ok())
                            })
                        })
                        .collect()
                });
            if is_sc {
                // Same rule as the sharing endpoint: SoundCloud decides, the
                // local copy only records what it accepted.
                let Some(t) = token.as_deref() else {
                    return Ok(err(401, "unauthorized"));
                };
                if update.is_empty() && track_ids.is_none() {
                    return Ok(err(400, "nothing to update"));
                }
                let cid = match s.client_id().await {
                    Ok(cid) => cid,
                    Err(e) => return Ok(err(502, &format!("SoundCloud unreachable: {e}"))),
                };
                if let Some(ids) = &track_ids {
                    update.insert("tracks".into(), json!(ids));
                }
                let payload = json!({ "playlist": update });
                let url = format!("{SC_API}/playlists/{}?client_id={cid}", id_of(urn));
                if let Err(message) = mirror_write(s, t, "PUT", &url, Some(&payload), false).await {
                    return Ok(err(502, &message));
                }
            }

            let store = s.store_for(ctx.owner).await;
            let mut store = store.lock().await;
            let mut playlist = store
                .find_playlist(urn)
                .unwrap_or_else(|| json!({ "urn": urn, "tracks": [], "local": true }));
            if let (Some(dst), Some(src)) = (playlist.as_object_mut(), input.as_object()) {
                for (k, v) in src {
                    if k == "tracks" {
                        continue;
                    }
                    dst.insert(k.clone(), v.clone());
                }
            }
            // `tracks: [{id}]` -> resolve ids to local track objects when we
            // have them cached in likes; otherwise keep the refs.
            if let Some(refs) = input.get("tracks").and_then(Value::as_array) {
                let store_likes = store.liked_tracks.clone();
                let tracks: Vec<Value> = refs
                    .iter()
                    .filter_map(|r| {
                        if let Some(u) = r.get("urn").and_then(Value::as_str) {
                            return store_likes
                                .iter()
                                .find(|t| t.get("urn").and_then(Value::as_str) == Some(u))
                                .cloned();
                        }
                        let id = r
                            .get("id")
                            .or_else(|| r.get("track_id"))
                            .map(|v| v.to_string().trim_matches('"').to_string());
                        id.and_then(|id| {
                            store_likes
                                .iter()
                                .find(|t| {
                                    t.get("id")
                                        .map(|v| v.to_string().trim_matches('"') == id.as_str())
                                        .unwrap_or(false)
                                })
                                .cloned()
                        })
                    })
                    .collect();
                if !tracks.is_empty() {
                    if let Some(obj) = playlist.as_object_mut() {
                        obj.insert("tracks".into(), json!(tracks));
                        obj.insert("track_count".into(), json!(tracks.len()));
                    }
                }
            }
            store.upsert_playlist(playlist.clone());
            ok(playlist)
        }
        ("POST", ["playlists", urn, "tracks"]) => {
            let b = body_json(&body);
            let add = b.get("add").and_then(Value::as_str).map(str::to_string);
            let order: Option<Vec<String>> = b.get("order").and_then(Value::as_array).map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            });

            // Resolve the added track before locking the store.
            let fetched = match add.as_deref() {
                Some(u) => {
                    let id = id_of(u);
                    let resolved = match token.as_deref() {
                        Some(t) => s.sc_get_opt(&format!("/tracks/{id}"), Some(t)).await,
                        None => None,
                    };
                    resolved
                        .map(normalize_urn)
                        .or_else(|| Some(json!({ "urn": u, "id": id.parse::<u64>().unwrap_or(0) })))
                }
                None => None,
            };

            let is_sc = urn.starts_with("soundcloud:playlists:");
            // Base: the hydrated local copy when present; otherwise the full
            // playlist detail for SC-owned playlists (SC dropped
            // `/playlists/{id}/tracks`, and the detail also carries the
            // metadata the local copy needs).
            let local = repaired_local_playlist(s, ctx.owner, token.as_deref(), urn).await;
            let mut playlist = local.clone();
            let mut tracks: Vec<Value> = local
                .as_ref()
                .and_then(|lp| lp.get("tracks").and_then(Value::as_array).cloned())
                .unwrap_or_default();
            // Only a complete base may be persisted and written back: a
            // partial base would truncate the list locally and on SoundCloud.
            let mut base_fresh = false;
            if playlist.is_none() && is_sc {
                let id = id_of(urn);
                match s
                    .sc_get(&format!("/playlists/{id}"), token.as_deref())
                    .await
                {
                    Ok((status, v)) if (200..300).contains(&status) => {
                        let detail = normalize_urn(v);
                        let expected = detail.get("track_count").and_then(Value::as_u64);
                        let mut list = detail
                            .get("tracks")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        let pre = list.len();
                        let dropped = hydrate_track_stubs(s, token.as_deref(), &mut list).await;
                        if !base_complete(pre, list.len(), expected) {
                            eprintln!(
                                "[playlists] refusing add: incomplete base for {urn} (listed {pre}, hydrated {}, expected {expected:?}, dropped {dropped})",
                                list.len(),
                            );
                            return Ok(err(502, "playlist base incomplete; refusing to write"));
                        }
                        tracks = list.into_iter().map(normalize_urn).collect();
                        playlist = Some(detail);
                        base_fresh = true;
                    }
                    _ => {
                        eprintln!("[playlists] refusing add: could not load base for {urn}");
                        return Ok(err(502, "could not load playlist base; refusing to write"));
                    }
                }
            }

            // A local copy is not a licence to overwrite SoundCloud blindly: the
            // write below replaces the remote track list wholesale, so a copy
            // that predates a change made in the web player or on another device
            // would delete those tracks. Re-read the remote list, require it to
            // be complete, and adopt it when it is longer than the local copy.
            if is_sc && playlist.is_some() && !base_fresh {
                let id = id_of(urn);
                match s
                    .sc_get(&format!("/playlists/{id}"), token.as_deref())
                    .await
                {
                    Ok((status, v)) if (200..300).contains(&status) => {
                        let detail = normalize_urn(v);
                        let expected = detail.get("track_count").and_then(Value::as_u64);
                        let mut list = detail
                            .get("tracks")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        let pre = list.len();
                        let dropped = hydrate_track_stubs(s, token.as_deref(), &mut list).await;
                        if !base_complete(pre, list.len(), expected) {
                            eprintln!(
                                "[playlists] refusing write: remote base unverifiable for {urn} (listed {pre}, hydrated {}, expected {expected:?}, dropped {dropped})",
                                list.len(),
                            );
                            return Ok(err(502, "playlist base incomplete; refusing to write"));
                        }
                        if list.len() >= tracks.len() {
                            // Remote is at least as complete as the local copy.
                            tracks = list.into_iter().map(normalize_urn).collect();
                            playlist = Some(detail);
                        }
                    }
                    _ => {
                        // The remote list cannot be read, so a write could delete
                        // tracks nobody can see right now. Refuse instead of
                        // applying a local-only change.
                        eprintln!("[playlists] refusing write for {urn}: base unreachable");
                        return Ok(err(
                            502,
                            "could not read the SoundCloud playlist; nothing was changed",
                        ));
                    }
                }
            }

            if let Some(order) = order {
                // A partial order (for example while further pages are still
                // loading) must never replace the base: everything the client
                // did not list would be deleted locally and on SoundCloud.
                if !order_matches_base(&tracks, &order) {
                    eprintln!(
                        "[playlists] refusing order for {urn}: {} base tracks, {} ordered",
                        tracks.len(),
                        order.len(),
                    );
                    return Ok(err(
                        409,
                        "playlist order is incomplete; reload the playlist and retry",
                    ));
                }
                let mut ordered: Vec<Value> = Vec::new();
                for u in &order {
                    if let Some(t) = tracks
                        .iter()
                        .find(|t| urn_of(t).as_deref() == Some(u.as_str()))
                    {
                        ordered.push(t.clone());
                    }
                }
                tracks = ordered;
            }

            // Appended after the order so a combined order+add request reorders
            // the base first and then appends the new track.
            if let Some(track) = fetched {
                append_unique(&mut tracks, track);
            }

            // SoundCloud first: the local copy below records what the server
            // accepted. A rejected or unreachable write leaves both untouched
            // instead of showing a track list SoundCloud does not have.
            if is_sc {
                let Some(t) = token.as_deref() else {
                    return Ok(err(401, "unauthorized"));
                };
                let cid = match s.client_id().await {
                    Ok(cid) => cid,
                    Err(e) => return Ok(err(502, &format!("SoundCloud unreachable: {e}"))),
                };
                let ids: Vec<Value> = tracks
                    .iter()
                    .filter_map(urn_of)
                    .filter_map(|u| id_of(&u).parse::<i64>().ok().map(|n| json!(n)))
                    .collect();
                let payload = json!({ "playlist": { "tracks": ids } });
                let url = format!("{SC_API}/playlists/{}?client_id={cid}", id_of(urn));
                if let Err(message) = mirror_write(s, t, "PUT", &url, Some(&payload), false).await {
                    return Ok(err(502, &message));
                }
            }

            let mut playlist = playlist.unwrap_or_else(
                || json!({ "urn": urn, "tracks": [], "track_count": 0, "local": !is_sc }),
            );
            if let Some(obj) = playlist.as_object_mut() {
                obj.insert("track_count".into(), json!(tracks.len()));
                obj.insert("tracks".into(), json!(tracks));
            }
            s.store_for(ctx.owner)
                .await
                .lock()
                .await
                .upsert_playlist(playlist.clone());
            ok(playlist)
        }
        ("DELETE", ["playlists", urn]) => {
            if urn.starts_with("soundcloud:playlists:") {
                let Some(t) = token.as_deref() else {
                    return Ok(err(401, "unauthorized"));
                };
                let cid = match s.client_id().await {
                    Ok(cid) => cid,
                    Err(e) => return Ok(err(502, &format!("SoundCloud unreachable: {e}"))),
                };
                let url = format!("{SC_API}/playlists/{}?client_id={cid}", id_of(urn));
                // Delete on SoundCloud first; 404 means it is already gone.
                if let Err(message) = mirror_write(s, t, "DELETE", &url, None, true).await {
                    return Ok(err(502, &message));
                }
            }
            s.store_for(ctx.owner)
                .await
                .lock()
                .await
                .delete_playlist(urn);
            ok(json!({ "ok": true }))
        }
        ("PUT", ["playlists", urn, "sharing"]) => {
            let b = body_json(&body);
            let Some(sharing) = normalize_sharing(b.get("sharing")) else {
                return Ok(err(400, "sharing must be \"public\" or \"private\""));
            };

            // An SC-owned set keeps its real privacy on SoundCloud, so the
            // remote write happens first and the local copy only mirrors the
            // answer. A background write would race the refetch and could
            // keep showing the old flag; a failed write must not flip the
            // app's state at all.
            if urn.starts_with("soundcloud:playlists:") {
                let Some(t) = token.as_deref() else {
                    return Ok(err(401, "unauthorized"));
                };
                let cid = match s.client_id().await {
                    Ok(cid) => cid,
                    Err(e) => {
                        eprintln!("[playlists] sharing PUT {urn}: no client_id: {e}");
                        return Ok(err(502, "could not reach SoundCloud"));
                    }
                };
                let url = format!("{SC_API}/playlists/{}?client_id={cid}", id_of(urn));
                let payload = json!({ "playlist": { "sharing": sharing } });
                match super::super::webview::execute(&s.app, Some(t), "PUT", &url, Some(&payload))
                    .await
                {
                    Ok(r) if (200..300).contains(&r.status) => {}
                    Ok(r) => {
                        eprintln!(
                            "[playlists] sharing PUT {urn} -> {} captcha={}",
                            r.status,
                            r.captcha.is_some()
                        );
                        return Ok(err(502, "SoundCloud rejected the privacy change"));
                    }
                    Err(e) => {
                        eprintln!("[playlists] sharing PUT {urn} failed: {e}");
                        return Ok(err(
                            502,
                            "SoundCloud unreachable; the privacy change was not saved",
                        ));
                    }
                }
            }

            let store = s.store_for(ctx.owner).await;
            let mut store = store.lock().await;
            if let Some(mut playlist) = store.find_playlist(urn) {
                if let Some(obj) = playlist.as_object_mut() {
                    obj.insert("sharing".into(), json!(sharing));
                }
                store.upsert_playlist(playlist);
            }
            ok(json!({ "ok": true, "sharing": sharing }))
        }

        // ── users ───────────────────────────────────────────────────
        _ => err(404, "not found"),
    };
    Ok(resp)
}

/// Local playlist copy with stubs hydrated and (for SC-owned playlists) any
/// missing metadata refilled from the SoundCloud detail. The repair is
/// persisted, but a partial fetch never drops stored tracks.
async fn repaired_local_playlist(
    s: &DirectState,
    owner: Option<u64>,
    token: Option<&str>,
    urn: &str,
) -> Option<Value> {
    let local = {
        let store = s.store_for(owner).await;
        let store = store.lock().await;
        store.find_playlist(urn)
    }?;
    let mut repaired = local;
    let mut changed = false;

    let mut tracks = repaired
        .get("tracks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // Most playlist reads carry fully populated tracks: skip both the clone
    // used for the diff and the hydration call unless a stub is present.
    if tracks.iter().any(|t| t.get("title").is_none()) {
        let before = tracks.clone();
        hydrate_track_stubs(s, token, &mut tracks).await;
        if tracks != before && tracks.len() == before.len() {
            if let Some(obj) = repaired.as_object_mut() {
                obj.insert("track_count".into(), json!(tracks.len()));
                obj.insert("tracks".into(), json!(tracks));
            }
            changed = true;
        }
    }

    // The old reorder fallback could create a bare entry without a title or
    // artwork; refill those from the SoundCloud detail.
    if urn.starts_with("soundcloud:playlists:") && repaired.get("title").is_none() {
        let id = id_of(urn);
        if let Ok((status, detail)) = s.sc_get(&format!("/playlists/{id}"), token).await {
            if (200..300).contains(&status) {
                if let (Some(dst), Some(src)) = (repaired.as_object_mut(), detail.as_object()) {
                    for key in [
                        "title",
                        "description",
                        "artwork_url",
                        "user",
                        "genre",
                        "created_at",
                        "sharing",
                        "permalink_url",
                        "duration",
                    ] {
                        let empty = dst.get(key).map(Value::is_null).unwrap_or(true);
                        if empty {
                            if let Some(val) = src.get(key) {
                                dst.insert(key.to_string(), val.clone());
                                changed = true;
                            }
                        }
                    }
                }
            }
        }
    }

    // Self-heal short local copies: if the SC-owned copy lists fewer tracks
    // than a freshly fetched complete SC detail, adopt the SC tracks. Never
    // shrink — a shorter remote side means it was already overwritten, and
    // the local copy is the only full record left. Checked once per URN per
    // session so reads stay cheap.
    if urn.starts_with("soundcloud:playlists:") {
        let fresh_check = {
            let mut seen = s.verified_playlists.lock().await;
            seen.insert(urn.to_string())
        };
        if fresh_check {
            let local_len = repaired
                .get("tracks")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0);
            let id = id_of(urn);
            if let Ok((status, v)) = s.sc_get(&format!("/playlists/{id}"), token).await {
                if (200..300).contains(&status) {
                    // SoundCloud owns the privacy of its own sets: adopt its
                    // value, or a stale local copy would keep showing the wrong
                    // badge forever (another client may have toggled it).
                    if let Some(sc_sharing) = normalize_sharing(v.get("sharing")) {
                        if repaired.get("sharing").and_then(Value::as_str) != Some(sc_sharing) {
                            if let Some(obj) = repaired.as_object_mut() {
                                obj.insert("sharing".into(), json!(sc_sharing));
                            }
                            changed = true;
                        }
                    }
                    let expected = v.get("track_count").and_then(Value::as_u64);
                    let mut list = v
                        .get("tracks")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let pre = list.len();
                    hydrate_track_stubs(s, token, &mut list).await;
                    if base_complete(pre, list.len(), expected) && list.len() > local_len {
                        eprintln!(
                            "[playlists] self-healed short copy {urn}: {local_len} -> {} tracks",
                            list.len()
                        );
                        if let Some(obj) = repaired.as_object_mut() {
                            obj.insert("track_count".into(), json!(list.len()));
                            obj.insert(
                                "tracks".into(),
                                json!(list.into_iter().map(normalize_urn).collect::<Vec<_>>()),
                            );
                        }
                        changed = true;
                    }
                }
            }
        }
    }

    if changed {
        s.store_for(owner)
            .await
            .lock()
            .await
            .upsert_playlist(repaired.clone());
    }
    Some(repaired)
}

/// Base-completeness gate for playlist writes: the SC detail must list every
/// track (`pre_len` matches `track_count` when the count is known) and
/// hydration must resolve all stubs (`post_len == pre_len`). Anything less
/// fails closed so a partial base can never be persisted or PUT back to
/// SoundCloud (which would truncate the remote list).
pub(crate) fn base_complete(pre_len: usize, post_len: usize, expected: Option<u64>) -> bool {
    if post_len != pre_len {
        return false;
    }
    match expected {
        Some(e) => e as usize == pre_len,
        None => true,
    }
}

/// True when the client's order covers the base exactly: same urns, no
/// duplicates, no additions. The write path replaces the remote track list with
/// this order, so anything less would delete tracks the client never saw.
pub(crate) fn order_matches_base(base: &[Value], order: &[String]) -> bool {
    use std::collections::HashSet;
    let base_urns: HashSet<String> = base.iter().filter_map(urn_of).collect();
    let order_urns: HashSet<&str> = order.iter().map(String::as_str).collect();
    base_urns.len() == base.len()
        && order_urns.len() == order.len()
        && base_urns.iter().all(|u| order_urns.contains(u.as_str()))
        && order_urns.iter().all(|u| base_urns.contains(*u))
}

/// Deduplicated append. Two entries are the same track when their urns match,
/// or when their raw SC ids match (unhydrated `{id}` stubs carry no urn).
/// Returns true when the track was added.
pub(crate) fn append_unique(tracks: &mut Vec<Value>, track: Value) -> bool {
    let key = urn_of(&track).or_else(|| {
        track
            .get("id")
            .map(|i| i.to_string().trim_matches('"').to_string())
    });
    let Some(key) = key.filter(|k| !k.is_empty()) else {
        tracks.push(track);
        return true;
    };
    let dup = tracks.iter().any(|t| {
        urn_of(t).as_deref() == Some(key.as_str())
            || t.get("id")
                .map(|i| i.to_string().trim_matches('"').to_string())
                .as_deref()
                == Some(key.as_str())
    });
    if dup {
        return false;
    }
    tracks.push(track);
    true
}

#[cfg(test)]
mod tests {
    use super::{append_unique, base_complete, order_matches_base};
    use serde_json::json;

    fn stub(id: u64) -> serde_json::Value {
        json!({ "id": id, "kind": "track" })
    }

    fn full(id: u64) -> serde_json::Value {
        json!({ "id": id, "kind": "track", "title": "t", "urn": format!("soundcloud:tracks:{id}") })
    }

    fn urn(id: u64) -> String {
        format!("soundcloud:tracks:{id}")
    }

    #[test]
    fn order_must_cover_the_whole_base() {
        let base = vec![full(1), full(2), full(3)];
        assert!(order_matches_base(&base, &[urn(1), urn(2), urn(3)]));
        assert!(order_matches_base(&base, &[urn(3), urn(1), urn(2)]));
        // A page-sized subset would delete the tracks it does not list.
        assert!(!order_matches_base(&base, &[urn(1), urn(2)]));
        // An unknown urn would add a track behind the client's back.
        assert!(!order_matches_base(
            &base,
            &[urn(1), urn(2), urn(3), urn(9)]
        ));
        // Duplicates are not a permutation.
        assert!(!order_matches_base(&base, &[urn(1), urn(1), urn(3)]));
        // A base row without a urn cannot be matched, so the write is refused.
        assert!(!order_matches_base(&[full(1), stub(2)], &[urn(1), urn(2)]));
        assert!(order_matches_base(&[], &[]));
    }

    #[test]
    fn complete_base_passes_all_gates() {
        assert!(base_complete(30, 30, Some(30)));
        assert!(base_complete(5, 5, None));
        assert!(base_complete(0, 0, Some(0)));
    }

    #[test]
    fn dropped_hydration_fails_closed() {
        assert!(!base_complete(290, 285, Some(290)));
        assert!(!base_complete(290, 285, None));
    }

    #[test]
    fn short_listing_fails_closed() {
        assert!(!base_complete(25, 25, Some(30)));
    }

    #[test]
    fn append_unique_dedupes_by_urn() {
        let mut tracks = vec![full(1), full(2)];
        assert!(!append_unique(&mut tracks, full(1)));
        assert_eq!(tracks.len(), 2);
        assert!(append_unique(&mut tracks, full(3)));
        assert_eq!(tracks.len(), 3);
        // id-only stub with a matching id counts as the same track
        assert!(!append_unique(&mut tracks, stub(2)));
        assert_eq!(tracks.len(), 3);
    }
}
