// Contract fixture: never runs a real analysis or sends source code anywhere.
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == "--version") {
        println!("ctrace v0.85.0");
        return;
    }
    if args.iter().any(|arg| arg == "--help") {
        println!("--stack-limit BYTES --smt-timeout-ms N");
        return;
    }
    let configured = args.iter().any(|arg| arg == "--config");
    assert_eq!(args.iter().any(|arg| arg == "--static"), !configured);
    assert!(args.iter().any(|arg| arg == "--sarif-format"));
    let value = |key: &str| &args[args.iter().position(|arg| arg == key).unwrap() + 1];
    if cfg!(windows) {
        for arg in args.iter().skip(1) { assert!(!arg.contains('\\'), "CLI path was not normalized: {arg}"); }
    }
    if configured {
        assert_eq!(std::fs::read_to_string(value("--config")).unwrap(), "{}");
        assert_eq!(std::fs::read_to_string(value("--compile-commands")).unwrap(), "[]");
    }
    let input = std::fs::read_to_string(value("--input")).unwrap();
    if input == "wait" {
        std::thread::sleep(std::time::Duration::from_secs(60));
    }
    if input == "verbose" {
        let line = "x".repeat(8192);
        for _ in 0..192 {
            println!("{line}");
            eprintln!("{line}");
        }
    }
    std::fs::write(value("--report-file"), r#"{"version":"2.1.0","runs":[{"results":[]}]}"#).unwrap();
    for flag in ["--stack-limit", "--smt-timeout-ms"] {
        if args.iter().any(|arg| arg == flag) {
            println!("{flag} {}", value(flag));
        }
    }
    println!("analysis complete");
    eprintln!("fixture diagnostic");
    std::process::exit(if input == "verbose" || input == "clean" { 0 } else { 1 });
}
