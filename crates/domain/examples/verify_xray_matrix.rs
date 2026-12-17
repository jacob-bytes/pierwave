//! `verify-xray.sh` 的旧辅助程序入口。
//!
//! 实现已经移入 `crates/master/src/verify_xray.rs`，与
//! `pierwave-master verify-xray <子命令>` 共用同一份代码；这里只保留一个轻量
//! example，让既有命令继续可用：
//!
//! ```text
//! cargo build --example verify_xray_matrix -p pierwave-domain
//! ./target/debug/examples/verify_xray_matrix combos
//! ```
//!
//! 新流程（以及 bootstrap）优先使用主控二进制里的自包含子命令，不需要构建 example。

#[path = "../../master/src/verify_xray.rs"]
mod verify_xray;

fn main() -> std::process::ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match verify_xray::run_cli(&args) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("verify_xray_matrix: {error}");
            std::process::ExitCode::from(1)
        }
    }
}
