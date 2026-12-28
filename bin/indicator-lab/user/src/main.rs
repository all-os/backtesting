mod api;
mod bootstrap;
mod model;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use std::{env, net::SocketAddr};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    load_env_file()?;

    match env::args().nth(1).as_deref() {
        Some("bootstrap") => bootstrap::provision().await?,
        Some("serve") | None => serve().await?,
        Some(command) => {
            return Err(format!("unknown command {command:?}; use `serve` or `bootstrap`").into());
        }
    }

    Ok(())
}

fn load_env_file() -> Result<(), dotenvy::Error> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(".env");
    if path.is_file() {
        dotenvy::from_path(path)?;
    }
    Ok(())
}

async fn serve() -> Result<(), Box<dyn std::error::Error>> {
    let database_options = database_options()?;
    let pool = PgPoolOptions::new()
        .max_connections(10)
        .connect_with(database_options)
        .await
        .map_err(|error| format!("could not connect to PostgreSQL: {error}"))?;

    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .map_err(|error| format!("could not apply Indicator Lab database migrations: {error}"))?;

    let host = env::var("INDICATOR_USER_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let port = env::var("INDICATOR_USER_PORT")
        .unwrap_or_else(|_| "3002".to_owned())
        .parse::<u16>()
        .map_err(|_| "INDICATOR_USER_PORT must be a valid TCP port")?;
    let address: SocketAddr = format!("{host}:{port}").parse().map_err(
        |_| "INDICATOR_USER_HOST and INDICATOR_USER_PORT must form a valid socket address",
    )?;
    let listener = tokio::net::TcpListener::bind(address).await?;

    eprintln!("[indicator-user-service] listening at http://{address}");
    axum::serve(listener, api::router(pool)).await?;
    Ok(())
}

fn database_options() -> Result<PgConnectOptions, Box<dyn std::error::Error>> {
    if let Ok(database_url) = env::var("DATABASE_URL") {
        return database_url
            .parse::<PgConnectOptions>()
            .map_err(|error| format!("DATABASE_URL is invalid: {error}").into());
    }

    let password = env::var("INDICATOR_LAB_DATABASE_PASSWORD").map_err(|_| {
        "DATABASE_URL is unset; set INDICATOR_LAB_DATABASE_PASSWORD to use the default local database connection"
    })?;
    if password.is_empty() {
        return Err("INDICATOR_LAB_DATABASE_PASSWORD must not be empty".into());
    }

    let host = env::var("INDICATOR_LAB_DATABASE_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let port = env::var("INDICATOR_LAB_DATABASE_PORT")
        .unwrap_or_else(|_| "5432".to_owned())
        .parse::<u16>()
        .map_err(|_| "INDICATOR_LAB_DATABASE_PORT must be a valid TCP port")?;

    Ok(PgConnectOptions::new()
        .host(&host)
        .port(port)
        .username("indicator_lab_app")
        .password(&password)
        .database("indicator_lab"))
}
