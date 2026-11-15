//! Small Windows-native HTTPS adapter for Azure Speech.
//!
//! WinHTTP uses Schannel and Windows' automatic proxy selection. A machine
//! without a proxy therefore connects directly; a machine with a configured
//! Windows proxy/PAC can use it without requiring an app-specific setting.

use std::{ffi::c_void, ptr::null_mut};
use windows::{
    core::PCWSTR,
    Win32::Networking::WinHttp::{
        WinHttpAddRequestHeaders, WinHttpCloseHandle, WinHttpConnect, WinHttpOpen,
        WinHttpOpenRequest, WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData,
        WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetTimeouts,
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_ADDREQ_FLAG_ADD, WINHTTP_FLAG_SECURE,
        WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    },
};

const MAX_BODY: usize = 16 * 1024 * 1024;

pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}

struct Handle(*mut c_void);
impl Handle {
    fn new(value: *mut c_void) -> Result<Self, String> {
        (!value.is_null())
            .then_some(Self(value))
            .ok_or_else(|| "speech_network_failed".into())
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = WinHttpCloseHandle(self.0);
            }
        }
    }
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn request(
    method: &str,
    endpoint: &str,
    headers: &[(String, String)],
    body: &[u8],
) -> Result<Response, String> {
    let url = url::Url::parse(endpoint).map_err(|_| "speech_network_failed")?;
    if url.scheme() != "https" || url.port().is_some() || url.username() != "" {
        return Err("speech_network_failed".into());
    }
    let host = url.host_str().ok_or("speech_network_failed")?;
    let path = match (url.path(), url.query()) {
        ("", None) => "/".to_owned(),
        (path, None) => path.to_owned(),
        (path, Some(query)) => format!("{path}?{query}"),
    };
    let host_wide = wide(host);
    let method_wide = wide(method);
    let path_wide = wide(&path);
    let agent_wide = wide("TeacherCui-Speech");
    let header_text = headers
        .iter()
        .map(|(name, value)| format!("{name}: {value}\r\n"))
        .collect::<String>();
    let header_wide = wide(&header_text);

    // SAFETY: all WinHTTP pointers are owned by the guards below, and every
    // UTF-16 buffer lives until the corresponding synchronous call returns.
    unsafe {
        let session = Handle::new(WinHttpOpen(
            PCWSTR(agent_wide.as_ptr()),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        ))?;
        let connect = Handle::new(WinHttpConnect(
            session.0,
            PCWSTR(host_wide.as_ptr()),
            443,
            0,
        ))?;
        let request = Handle::new(WinHttpOpenRequest(
            connect.0,
            PCWSTR(method_wide.as_ptr()),
            PCWSTR(path_wide.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null(),
            WINHTTP_FLAG_SECURE,
        ))?;
        WinHttpSetTimeouts(request.0, 20_000, 20_000, 20_000, 20_000)
            .map_err(|_| "speech_network_failed")?;
        if !headers.is_empty() {
            WinHttpAddRequestHeaders(
                request.0,
                &header_wide[..header_wide.len().saturating_sub(1)],
                WINHTTP_ADDREQ_FLAG_ADD,
            )
            .map_err(|_| "speech_network_failed")?;
        }
        let body_ptr = (!body.is_empty()).then_some(body.as_ptr().cast::<c_void>());
        WinHttpSendRequest(
            request.0,
            None,
            body_ptr,
            body.len().try_into().map_err(|_| "speech_network_failed")?,
            body.len().try_into().map_err(|_| "speech_network_failed")?,
            0,
        )
        .map_err(|_| "speech_network_failed")?;
        WinHttpReceiveResponse(request.0, null_mut()).map_err(|_| "speech_network_failed")?;

        let mut status = 0u32;
        let mut status_len = std::mem::size_of::<u32>() as u32;
        WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some((&mut status as *mut u32).cast()),
            &mut status_len,
            null_mut(),
        )
        .map_err(|_| "speech_network_failed")?;

        let mut result = Vec::new();
        loop {
            let mut available = 0u32;
            WinHttpQueryDataAvailable(request.0, &mut available)
                .map_err(|_| "speech_network_failed")?;
            if available == 0 {
                break;
            }
            let available = available as usize;
            if result.len().saturating_add(available) > MAX_BODY {
                return Err("speech_response_invalid".into());
            }
            let start = result.len();
            result.resize(start + available, 0);
            let mut read = 0u32;
            WinHttpReadData(
                request.0,
                result[start..].as_mut_ptr().cast(),
                available as u32,
                &mut read,
            )
            .map_err(|_| "speech_network_failed")?;
            result.truncate(start + read as usize);
            if read == 0 {
                break;
            }
        }
        Ok(Response {
            status: u16::try_from(status).map_err(|_| "speech_network_failed")?,
            body: result,
        })
    }
}
