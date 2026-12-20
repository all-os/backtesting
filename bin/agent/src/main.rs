#[tokio::main]
async fn main() -> anyhow::Result<()> {
    backtesting_agent::run().await
}
