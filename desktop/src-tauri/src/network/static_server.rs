use std::net::SocketAddr;
use std::path::PathBuf;

use bytes::Bytes;
use futures_util::stream;
use tokio::fs::File;
use tokio::io::AsyncReadExt;
use warp::Filter;
use warp::http::{Response, StatusCode};
use warp::hyper::Body;

const STREAM_CHUNK_BYTES: usize = 64 * 1024;

use crate::network::server::cors;

fn content_type_for(filename: &str) -> &'static str {
    if filename.ends_with(".png") {
        "image/png"
    } else if filename.ends_with(".webp") {
        "image/webp"
    } else if filename.ends_with(".gif") {
        "image/gif"
    } else if filename.ends_with(".svg") {
        "image/svg+xml"
    } else if filename.ends_with(".jpg") || filename.ends_with(".jpeg") {
        "image/jpeg"
    } else {
        "application/octet-stream"
    }
}

pub async fn start(wallpapers_dir: PathBuf) -> u16 {
    let wallpapers = wallpapers_dir.clone();

    let wallpaper_route = warp::path("wallpapers")
        .and(warp::path::param::<String>())
        .and(warp::path::end())
        .and_then(move |filename: String| {
            let dir = wallpapers.clone();
            async move {
                if filename.contains("..") || filename.contains('/') || filename.contains('\\') {
                    return Ok::<_, warp::Rejection>(
                        Response::builder()
                            .status(StatusCode::BAD_REQUEST)
                            .body(Body::empty())
                            .unwrap(),
                    );
                }

                let path = dir.join(&filename);
                let file = match File::open(&path).await {
                    Ok(f) => f,
                    Err(_) => {
                        return Ok(Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Body::empty())
                            .unwrap());
                    }
                };

                let metadata = match file.metadata().await {
                    Ok(m) => m,
                    Err(_) => {
                        return Ok(Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Body::empty())
                            .unwrap());
                    }
                };
                let total = metadata.len();
                let ct = content_type_for(&filename);

                // Stream the wallpaper in chunks instead of buffering the whole
                // (possibly multi-MB) image in memory per request. Wallpaper
                // filenames are timestamped and immutable, so let the WebView
                // cache them aggressively.
                let body_stream = stream::unfold(
                    (file, vec![0u8; STREAM_CHUNK_BYTES]),
                    |(mut file, mut buf)| async move {
                        match file.read(&mut buf).await {
                            Ok(0) => None,
                            Ok(n) => Some((
                                Ok::<Bytes, std::io::Error>(Bytes::copy_from_slice(&buf[..n])),
                                (file, buf),
                            )),
                            Err(e) => Some((Err(e), (file, buf))),
                        }
                    },
                );

                Ok(Response::builder()
                    .status(StatusCode::OK)
                    .header("Content-Type", ct)
                    .header("Content-Length", total.to_string())
                    .header("Cache-Control", "public, max-age=31536000, immutable")
                    .header("Access-Control-Allow-Origin", "*")
                    .body(Body::wrap_stream(body_stream))
                    .unwrap())
            }
        });

    let routes = wallpaper_route.with(cors());

    let addr: SocketAddr = ([127, 0, 0, 1], 0).into();
    let (addr, server) = warp::serve(routes).bind_ephemeral(addr);
    tokio::spawn(server);

    println!("[StaticServer] http://127.0.0.1:{}", addr.port());
    addr.port()
}
