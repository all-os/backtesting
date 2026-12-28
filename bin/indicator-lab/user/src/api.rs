use crate::model::{AgentMessage, validate_messages};
use axum::{
    Json, Router,
    extract::{
        DefaultBodyLimit, Path as AxumPath, Query, Request, State, rejection::JsonRejection,
    },
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, types::Json as SqlJson};
use uuid::Uuid;

const MAX_REQUEST_BYTES: usize = 5_000_000;
const MAX_SCRIPT_NAME_CHARACTERS: usize = 120;
const MAX_SCRIPT_SOURCE_CHARACTERS: usize = 300_000;
const MAX_CHAT_TITLE_CHARACTERS: usize = 128;
const DEFAULT_CHAT_PAGE_SIZE: i64 = 30;
const MAX_CHAT_PAGE_SIZE: i64 = 100;

pub fn router(pool: PgPool) -> Router {
    Router::new()
        .route("/api/user/health", get(health))
        .route("/api/user/scripts", get(list_scripts).post(create_script))
        .route(
            "/api/user/scripts/{id}",
            get(get_script).put(update_script).delete(delete_script),
        )
        .route("/api/user/chats", get(list_chats).post(create_chat))
        .route(
            "/api/user/chats/{id}",
            get(get_chat).put(update_chat).delete(delete_chat),
        )
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .layer(middleware::from_fn(no_store))
        .with_state(pool)
}

async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

async fn health(State(pool): State<PgPool>) -> Result<StatusCode, ApiError> {
    sqlx::query("SELECT 1")
        .execute(&pool)
        .await
        .map_err(database_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct ScriptSummary {
    id: Uuid,
    name: String,
    revision: i32,
    created_at: String,
    updated_at: String,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Script {
    id: Uuid,
    name: String,
    source: String,
    revision: i32,
    created_at: String,
    updated_at: String,
}

async fn list_scripts(State(pool): State<PgPool>) -> Result<Json<Vec<ScriptSummary>>, ApiError> {
    let scripts = sqlx::query_as::<_, ScriptSummary>(
        "SELECT id, name, revision, created_at::text AS created_at, updated_at::text AS updated_at \
         FROM indicator_lab.scripts ORDER BY updated_at DESC, id",
    )
    .fetch_all(&pool)
    .await
    .map_err(database_error)?;
    Ok(Json(scripts))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateScript {
    name: String,
    source: String,
}

async fn create_script(
    State(pool): State<PgPool>,
    request: Result<Json<CreateScript>, JsonRejection>,
) -> Result<(StatusCode, Json<Script>), ApiError> {
    let Json(request) = parse_json(request)?;
    let name = validate_script_name(request.name)?;
    validate_script_source(&request.source)?;
    let id = Uuid::new_v4();

    let script = sqlx::query_as::<_, Script>(
        "INSERT INTO indicator_lab.scripts (id, name, source) VALUES ($1, $2, $3) \
         RETURNING id, name, source, revision, created_at::text AS created_at, updated_at::text AS updated_at",
    )
    .bind(id)
    .bind(name)
    .bind(request.source)
    .fetch_one(&pool)
    .await
    .map_err(database_error)?;
    Ok((StatusCode::CREATED, Json(script)))
}

async fn get_script(
    State(pool): State<PgPool>,
    AxumPath(raw_id): AxumPath<String>,
) -> Result<Json<Script>, ApiError> {
    let id = parse_id(&raw_id)?;
    let script = sqlx::query_as::<_, Script>(
        "SELECT id, name, source, revision, created_at::text AS created_at, updated_at::text AS updated_at \
         FROM indicator_lab.scripts WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&pool)
    .await
    .map_err(database_error)?
    .ok_or_else(ApiError::not_found_script)?;
    Ok(Json(script))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateScript {
    expected_revision: i32,
    name: Option<String>,
    source: Option<String>,
}

async fn update_script(
    State(pool): State<PgPool>,
    AxumPath(raw_id): AxumPath<String>,
    request: Result<Json<UpdateScript>, JsonRejection>,
) -> Result<Json<Script>, ApiError> {
    let id = parse_id(&raw_id)?;
    let Json(request) = parse_json(request)?;
    if request.expected_revision < 1 {
        return Err(ApiError::bad_request(
            "expectedRevision must be a positive revision number.",
        ));
    }
    if request.name.is_none() && request.source.is_none() {
        return Err(ApiError::bad_request(
            "Provide a new script name, source, or both.",
        ));
    }
    let name = request.name.map(validate_script_name).transpose()?;
    if let Some(source) = &request.source {
        validate_script_source(source)?;
    }

    let script = sqlx::query_as::<_, Script>(
        "UPDATE indicator_lab.scripts \
         SET name = COALESCE($3, name), source = COALESCE($4, source), \
             revision = revision + 1, updated_at = clock_timestamp() \
         WHERE id = $1 AND revision = $2 \
         RETURNING id, name, source, revision, created_at::text AS created_at, updated_at::text AS updated_at",
    )
    .bind(id)
    .bind(request.expected_revision)
    .bind(name)
    .bind(request.source)
    .fetch_optional(&pool)
    .await
    .map_err(database_error)?;

    match script {
        Some(script) => Ok(Json(script)),
        None => ensure_revision_or_missing(&pool, "scripts", id).await?,
    }
}

async fn delete_script(
    State(pool): State<PgPool>,
    AxumPath(raw_id): AxumPath<String>,
) -> Result<StatusCode, ApiError> {
    let id = parse_id(&raw_id)?;
    let result = sqlx::query("DELETE FROM indicator_lab.scripts WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .map_err(database_error)?;
    if result.rows_affected() == 0 {
        return Err(ApiError::not_found_script());
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct ChatSummary {
    id: Uuid,
    title: String,
    revision: i32,
    created_at: String,
    updated_at: String,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Chat {
    id: Uuid,
    title: String,
    messages: SqlJson<Vec<AgentMessage>>,
    revision: i32,
    created_at: String,
    updated_at: String,
}

#[derive(Deserialize)]
struct ChatListQuery {
    offset: Option<i64>,
    limit: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatListResponse {
    items: Vec<ChatSummary>,
    next_offset: Option<i64>,
}

async fn list_chats(
    State(pool): State<PgPool>,
    Query(query): Query<ChatListQuery>,
) -> Result<Json<ChatListResponse>, ApiError> {
    let offset = query.offset.unwrap_or(0);
    let limit = query.limit.unwrap_or(DEFAULT_CHAT_PAGE_SIZE);
    if offset < 0 || offset > 1_000_000 || !(1..=MAX_CHAT_PAGE_SIZE).contains(&limit) {
        return Err(ApiError::bad_request(
            "Chat pagination requires offset from 0 to 1,000,000 and limit from 1 to 100.",
        ));
    }

    let items = sqlx::query_as::<_, ChatSummary>(
        "SELECT id, title, revision, created_at::text AS created_at, updated_at::text AS updated_at \
         FROM indicator_lab.chats ORDER BY updated_at DESC, id LIMIT $1 OFFSET $2",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(&pool)
    .await
    .map_err(database_error)?;
    let next_offset = (items.len() as i64 == limit).then_some(offset + items.len() as i64);
    Ok(Json(ChatListResponse { items, next_offset }))
}

async fn create_chat(State(pool): State<PgPool>) -> Result<(StatusCode, Json<Chat>), ApiError> {
    let chat = sqlx::query_as::<_, Chat>(
        "INSERT INTO indicator_lab.chats (id, title) VALUES ($1, 'New chat') \
         RETURNING id, title, messages, revision, created_at::text AS created_at, updated_at::text AS updated_at",
    )
    .bind(Uuid::new_v4())
    .fetch_one(&pool)
    .await
    .map_err(database_error)?;
    Ok((StatusCode::CREATED, Json(chat)))
}

async fn get_chat(
    State(pool): State<PgPool>,
    AxumPath(raw_id): AxumPath<String>,
) -> Result<Json<Chat>, ApiError> {
    let id = parse_id(&raw_id)?;
    let chat = sqlx::query_as::<_, Chat>(
        "SELECT id, title, messages, revision, created_at::text AS created_at, updated_at::text AS updated_at \
         FROM indicator_lab.chats WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&pool)
    .await
    .map_err(database_error)?
    .ok_or_else(ApiError::not_found_chat)?;
    Ok(Json(chat))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateChat {
    title: String,
    messages: Vec<AgentMessage>,
    expected_revision: i32,
}

async fn update_chat(
    State(pool): State<PgPool>,
    AxumPath(raw_id): AxumPath<String>,
    request: Result<Json<UpdateChat>, JsonRejection>,
) -> Result<Json<Chat>, ApiError> {
    let id = parse_id(&raw_id)?;
    let Json(request) = parse_json(request)?;
    if request.expected_revision < 1 {
        return Err(ApiError::bad_request(
            "expectedRevision must be a positive revision number.",
        ));
    }
    let title = request.title.trim();
    if title.is_empty() || title.chars().count() > MAX_CHAT_TITLE_CHARACTERS {
        return Err(ApiError::bad_request(
            "Chat titles must contain between 1 and 128 characters.",
        ));
    }
    validate_messages(&request.messages).map_err(ApiError::bad_request)?;

    let chat = sqlx::query_as::<_, Chat>(
        "UPDATE indicator_lab.chats \
         SET title = $3, messages = $4, revision = revision + 1, updated_at = clock_timestamp() \
         WHERE id = $1 AND revision = $2 \
         RETURNING id, title, messages, revision, created_at::text AS created_at, updated_at::text AS updated_at",
    )
    .bind(id)
    .bind(request.expected_revision)
    .bind(title)
    .bind(SqlJson(request.messages))
    .fetch_optional(&pool)
    .await
    .map_err(database_error)?;

    match chat {
        Some(chat) => Ok(Json(chat)),
        None => ensure_revision_or_missing(&pool, "chats", id).await?,
    }
}

async fn delete_chat(
    State(pool): State<PgPool>,
    AxumPath(raw_id): AxumPath<String>,
) -> Result<StatusCode, ApiError> {
    let id = parse_id(&raw_id)?;
    let result = sqlx::query("DELETE FROM indicator_lab.chats WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .map_err(database_error)?;
    if result.rows_affected() == 0 {
        return Err(ApiError::not_found_chat());
    }
    Ok(StatusCode::NO_CONTENT)
}

fn validate_script_name(name: String) -> Result<String, ApiError> {
    let name = name.trim().to_owned();
    let length = name.chars().count();
    if length == 0 || length > MAX_SCRIPT_NAME_CHARACTERS {
        return Err(ApiError::bad_request(
            "Script names must contain between 1 and 120 characters.",
        ));
    }
    Ok(name)
}

fn parse_id(raw_id: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw_id).map_err(|_| ApiError::bad_request("Record IDs must be valid UUIDs."))
}

fn validate_script_source(source: &str) -> Result<(), ApiError> {
    if source.chars().count() > MAX_SCRIPT_SOURCE_CHARACTERS {
        return Err(ApiError::payload_too_large(
            "Script source exceeds the 300,000 character limit.",
        ));
    }
    Ok(())
}

async fn ensure_revision_or_missing<T>(
    pool: &PgPool,
    table: &'static str,
    id: Uuid,
) -> Result<T, ApiError> {
    let query = match table {
        "scripts" => "SELECT EXISTS(SELECT 1 FROM indicator_lab.scripts WHERE id = $1)",
        "chats" => "SELECT EXISTS(SELECT 1 FROM indicator_lab.chats WHERE id = $1)",
        _ => return Err(ApiError::internal()),
    };
    let exists: bool = sqlx::query_scalar(query)
        .bind(id)
        .fetch_one(pool)
        .await
        .map_err(database_error)?;
    if exists {
        Err(ApiError::conflict(
            "This record was changed elsewhere. Reload it before saving.",
        ))
    } else {
        Err(match table {
            "scripts" => ApiError::not_found_script(),
            _ => ApiError::not_found_chat(),
        })
    }
}

fn parse_json<T>(request: Result<Json<T>, JsonRejection>) -> Result<Json<T>, ApiError> {
    request.map_err(|rejection| {
        let status = rejection.status();
        if status == StatusCode::PAYLOAD_TOO_LARGE {
            ApiError::payload_too_large("Request body exceeds the 5 MB limit.")
        } else {
            ApiError::bad_request(format!("Invalid JSON request: {}", rejection.body_text()))
        }
    })
}

fn database_error(error: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(database_error) = &error
        && database_error.code().as_deref() == Some("23505")
    {
        return ApiError::conflict("A script with that name already exists.");
    }

    let unavailable = matches!(
        &error,
        sqlx::Error::Io(_) | sqlx::Error::PoolTimedOut | sqlx::Error::PoolClosed
    ) || matches!(
        &error,
        sqlx::Error::Database(database_error)
            if database_error.code().is_some_and(|code| {
                code.starts_with("08") || code.as_ref() == "57P03"
            })
    );
    eprintln!("[indicator-user-service] database request failed: {error}");
    if unavailable {
        ApiError::unavailable()
    } else {
        ApiError::internal()
    }
}

#[derive(Serialize)]
struct ErrorResponse {
    code: &'static str,
    message: String,
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl ApiError {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "validation_error",
            message: message.into(),
        }
    }

    fn payload_too_large(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "payload_too_large",
            message: message.into(),
        }
    }

    fn not_found_script() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "script_not_found",
            message: "Script not found.".to_owned(),
        }
    }

    fn not_found_chat() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "chat_not_found",
            message: "Chat not found.".to_owned(),
        }
    }

    fn conflict(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflict",
            message: message.into(),
        }
    }

    fn internal() -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal_error",
            message: "The user service could not complete the request.".to_owned(),
        }
    }

    fn unavailable() -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "database_unavailable",
            message: "The database is temporarily unavailable. Your changes have not been saved."
                .to_owned(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = Json(ErrorResponse {
            code: self.code,
            message: self.message,
        });
        (self.status, body).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_names_are_trimmed_and_bounded() {
        assert_eq!(validate_script_name("  RSI  ".to_owned()).unwrap(), "RSI");
        assert!(validate_script_name("  ".to_owned()).is_err());
        assert!(validate_script_name("x".repeat(121)).is_err());
    }

    #[test]
    fn script_source_is_bounded_but_can_be_empty() {
        assert!(validate_script_source("").is_ok());
        assert!(validate_script_source(&"x".repeat(MAX_SCRIPT_SOURCE_CHARACTERS)).is_ok());
        assert!(validate_script_source(&"x".repeat(MAX_SCRIPT_SOURCE_CHARACTERS + 1)).is_err());
    }

    #[test]
    fn endpoint_ids_are_uuid_typed() {
        assert!(Uuid::parse_str("2d9bfdfb-54d8-4eb6-87d1-1dc4a1766da1").is_ok());
        assert!(Uuid::parse_str("not-a-uuid").is_err());
    }
}
