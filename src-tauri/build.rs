//! 构建脚本：链接 `native/wma/` 的共用 C 组件。
//!
//! - 正式构建（CI / 打包）设置 `ANHE_WMA_REQUIRED=1`，此时原生静态库缺失会直接失败，
//!   避免静默产出“看起来能装但播不了 WMA”的安装包。
//! - 纯静态检查（本地 `cargo check`）不要求原生库；缺失时只发出警告，运行期由
//!   Rust 封装显式返回 “unavailable”，不会尝试调用不存在的符号。
//! - 库目录可用 `ANHE_WMA_LIB_DIR` 覆盖，默认
//!   `native/wma/.build/<target>/lib/{anhe_wma.lib|libanhe_wma.a}`。

use std::env;
use std::path::PathBuf;

/// 目标三元组 → `native/wma/build.sh` 的目标名。
fn native_target(target: &str) -> Option<&'static str> {
    match target {
        "x86_64-pc-windows-msvc" => Some("windows-x64"),
        "x86_64-unknown-linux-gnu" => Some("linux-x64"),
        "aarch64-apple-darwin" => Some("macos-arm64"),
        _ => None,
    }
}

fn env_truthy(key: &str) -> bool {
    matches!(
        env::var(key).ok().as_deref(),
        Some("1") | Some("true") | Some("TRUE") | Some("yes") | Some("on")
    )
}

fn main() {
    tauri_build::build();

    println!("cargo:rustc-check-cfg=cfg(anhe_wma_native)");
    println!("cargo:rerun-if-env-changed=ANHE_WMA_REQUIRED");
    println!("cargo:rerun-if-env-changed=ANHE_WMA_LIB_DIR");

    let target = env::var("TARGET").unwrap_or_default();
    let required = env_truthy("ANHE_WMA_REQUIRED");

    let Some(native) = native_target(&target) else {
        // 其它目标（Android / iOS / 副架构）不接入桌面 WMA 组件。
        if required {
            panic!("ANHE_WMA_REQUIRED=1，但目标 {target} 没有对应的 WMA 原生库");
        }
        return;
    };

    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR 未设置"));
    let repo_root = manifest_dir
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest_dir.clone());

    let lib_dir = env::var_os("ANHE_WMA_LIB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            repo_root
                .join("native")
                .join("wma")
                .join(".build")
                .join(native)
                .join("lib")
        });
    let windows = target.contains("windows");
    let lib_name = if windows {
        "anhe_wma.lib"
    } else {
        "libanhe_wma.a"
    };
    let lib_path = lib_dir.join(lib_name);

    println!("cargo:rerun-if-changed={}", lib_path.display());

    if lib_path.is_file() {
        println!("cargo:rustc-link-search=native={}", lib_dir.display());
        println!("cargo:rustc-link-lib=static=anhe_wma");
        if windows {
            // FFmpeg 静态库在 Windows 上依赖系统加密/注册表 API（见 native/wma/smoke.sh）。
            println!("cargo:rustc-link-lib=dylib=bcrypt");
            println!("cargo:rustc-link-lib=dylib=advapi32");
        } else {
            // Linux 与 macOS 的 FFmpeg 静态库都需要 libm。
            println!("cargo:rustc-link-lib=dylib=m");
        }
        println!("cargo:rustc-cfg=anhe_wma_native");
    } else if required {
        panic!(
            "ANHE_WMA_REQUIRED=1，但未找到 WMA 原生静态库：{}\n\
             请先运行 `bash native/wma/build.sh {native}`，或用 ANHE_WMA_LIB_DIR 指定库目录。",
            lib_path.display()
        );
    } else {
        println!(
            "cargo:warning=未找到 WMA 原生静态库（{}），本次构建不含 WMA 播放支持；正式构建请设置 ANHE_WMA_REQUIRED=1。",
            lib_path.display()
        );
    }
}
