fn main() {
    // Android 上 oboe / C++ 异常需要显式链接 libc++_shared，否则 APK 启动时
    // 会因缺少 __cxa_pure_virtual 等符号而 dlopen 失败。
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        println!("cargo:rustc-link-lib=dylib=c++_shared");
    }
    tauri_build::build()
}
