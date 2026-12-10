// IronVault Windows Hello 签名助手：单文件 Rust 可执行程序。
//
// 用途：以原生 WinRT（KeyCredentialManager / UserConsentVerifier）完成
//   1) 查询 Windows Hello 可用性；
//   2) 创建/覆盖 Hello 凭据；
//   3) 对固定挑战做一次受 PIN/生物识别保护的签名。
// PowerShell 5.1 无法投影 IAsyncOperation<IBuffer>，故改用本助手。
//
// 协议（stdout 单行，Node 侧解析）：
//   AVAIL:<状态>            availability 子命令
//   STATUS:<状态>           create / delete 子命令
//   SIG:<base64 签名>       sign 子命令成功
// 失败时 stderr 输出 ERR:<说明>，退出码非 0。
//
// 本程序不落盘任何签名或密钥材料，仅在内存中处理。

use std::process::ExitCode;

use windows::core::HSTRING;
use windows::Security::Credentials::UI::{UserConsentVerifier, UserConsentVerifierAvailability};
use windows::Security::Credentials::{
    KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialStatus,
};
use windows::Security::Cryptography::CryptographicBuffer;
use windows::Win32::System::Com::{CoInitializeEx, COINIT, COINIT_MULTITHREADED};

fn main() -> ExitCode {
    // WinRT 异步操作要求线程处于 COM 单元内；MTA 下的完成回调由线程池投递，
    // 因此可安全地阻塞等待 join()。
    unsafe {
        let _ = CoInitializeEx(None, COINIT(COINIT_MULTITHREADED.0));
    }

    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("availability") => availability(),
        Some("create") => create(args.get(1).map(String::as_str)),
        Some("delete") => delete(args.get(1).map(String::as_str)),
        Some("sign") => sign(
            args.get(1).map(String::as_str),
            args.get(2).map(String::as_str),
        ),
        _ => Err("用法: ironvault-hello-signer availability | create <name> | delete <name> | sign <name> <challenge-base64>".into()),
    };

    match result {
        Ok(line) => {
            println!("{line}");
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("ERR:{message}");
            ExitCode::FAILURE
        }
    }
}

fn availability() -> Result<String, String> {
    let op = UserConsentVerifier::CheckAvailabilityAsync().map_err(|e| e.to_string())?;
    let availability = op.join().map_err(|e| e.to_string())?;
    Ok(format!("AVAIL:{}", availability_name(availability)))
}

fn create(name: Option<&str>) -> Result<String, String> {
    let name = require_name(name)?;
    let op = KeyCredentialManager::RequestCreateAsync(&HSTRING::from(name), KeyCredentialCreationOption::ReplaceExisting)
        .map_err(|e| e.to_string())?;
    let result = op.join().map_err(|e| e.to_string())?;
    let status = result.Status().map_err(|e| e.to_string())?;
    if status != KeyCredentialStatus::Success {
        return Err(format!("凭据创建失败: {}", status_name(status)));
    }
    Ok("STATUS:Success".to_string())
}

fn delete(name: Option<&str>) -> Result<String, String> {
    let name = require_name(name)?;
    let op = KeyCredentialManager::DeleteAsync(&HSTRING::from(name)).map_err(|e| e.to_string())?;
    op.join().map_err(|e| e.to_string())?;
    Ok("STATUS:Success".to_string())
}

fn sign(name: Option<&str>, challenge_b64: Option<&str>) -> Result<String, String> {
    let name = require_name(name)?;
    let challenge_b64 = challenge_b64.ok_or("缺少挑战参数")?;

    let op = KeyCredentialManager::OpenAsync(&HSTRING::from(name)).map_err(|e| e.to_string())?;
    let open_result = op.join().map_err(|e| e.to_string())?;
    let open_status = open_result.Status().map_err(|e| e.to_string())?;
    if open_status != KeyCredentialStatus::Success {
        return Err(format!("凭据打开失败: {}", status_name(open_status)));
    }
    let credential = open_result.Credential().map_err(|e| e.to_string())?;

    let challenge =
        CryptographicBuffer::DecodeFromBase64String(&HSTRING::from(challenge_b64)).map_err(|e| e.to_string())?;
    let op = credential
        .RequestSignAsync(&challenge)
        .map_err(|e| e.to_string())?;
    let sign_result = op.join().map_err(|e| e.to_string())?;
    let status = sign_result.Status().map_err(|e| e.to_string())?;
    if status != KeyCredentialStatus::Success {
        return Err(format!("签名失败: {}", status_name(status)));
    }
    let signature = sign_result.Result().map_err(|e| e.to_string())?;
    let encoded = CryptographicBuffer::EncodeToBase64String(&signature).map_err(|e| e.to_string())?;
    Ok(format!("SIG:{encoded}"))
}

fn require_name(name: Option<&str>) -> Result<&str, String> {
    let name = name.ok_or("缺少凭据名称")?;
    if name.is_empty() {
        return Err("凭据名称为空".to_string());
    }
    Ok(name)
}

fn availability_name(value: UserConsentVerifierAvailability) -> &'static str {
    match value {
        UserConsentVerifierAvailability::Available => "Available",
        UserConsentVerifierAvailability::DeviceNotPresent => "DeviceNotPresent",
        UserConsentVerifierAvailability::NotConfiguredForUser => "NotConfiguredForUser",
        UserConsentVerifierAvailability::DisabledByPolicy => "DisabledByPolicy",
        UserConsentVerifierAvailability::DeviceBusy => "DeviceBusy",
        _ => "Unknown",
    }
}

fn status_name(value: KeyCredentialStatus) -> &'static str {
    match value {
        KeyCredentialStatus::Success => "Success",
        KeyCredentialStatus::UnknownError => "UnknownError",
        KeyCredentialStatus::NotFound => "NotFound",
        KeyCredentialStatus::UserCanceled => "UserCanceled",
        KeyCredentialStatus::UserPrefersPassword => "UserPrefersPassword",
        KeyCredentialStatus::CredentialAlreadyExists => "CredentialAlreadyExists",
        KeyCredentialStatus::SecurityDeviceLocked => "SecurityDeviceLocked",
        _ => "Unknown",
    }
}
