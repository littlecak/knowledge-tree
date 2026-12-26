//! V04: one-file Windows picker; imported bytes are still read only by ResourceService.
use crate::error::{AppError, AppResult};

#[cfg(windows)]
pub fn pick_file(resource_type: &str, owner: usize) -> AppResult<Option<String>> {
    use std::ffi::c_void;
    #[repr(C)]
    struct OpenFileName {
        size: u32, owner: *mut c_void, instance: *mut c_void,
        filter: *const u16, custom_filter: *mut u16, max_custom_filter: u32,
        filter_index: u32, file: *mut u16, max_file: u32,
        file_title: *mut u16, max_file_title: u32, initial_dir: *const u16,
        title: *const u16, flags: u32, file_offset: u16, extension_offset: u16,
        default_extension: *const u16, custom_data: isize, hook: *mut c_void,
        template_name: *const u16, reserved: *mut c_void, reserved_count: u32, flags_ex: u32,
    }
    #[link(name = "Comdlg32")]
    unsafe extern "system" {
        fn GetOpenFileNameW(value: *mut OpenFileName) -> i32;
        fn CommDlgExtendedError() -> u32;
    }
    let filter: Vec<u16> = match resource_type {
        "image" => "PNG / JPEG 图片\0*.png;*.jpg;*.jpeg\0所有文件\0*.*\0\0",
        "attachment" => "所有附件\0*.*\0\0",
        _ => return Err(AppError::new("VALIDATION_FAILED", "只允许图片或附件导入", None)),
    }.encode_utf16().collect();
    let title: Vec<u16> = "选择一个源文件（仅复制，不修改原件）\0".encode_utf16().collect();
    let mut buffer = vec![0u16; 32768];
    let mut value: OpenFileName = unsafe { std::mem::zeroed() };
    value.size = std::mem::size_of::<OpenFileName>() as u32;
    value.owner = owner as *mut c_void;
    value.filter = filter.as_ptr();
    value.filter_index = 1;
    value.file = buffer.as_mut_ptr();
    value.max_file = buffer.len() as u32;
    value.title = title.as_ptr();
    // Explorer UI; existing path/file only; no multi-select, no link dereference.
    value.flags = 0x00080000 | 0x00001000 | 0x00000800 | 0x00000008 | 0x00100000;
    if unsafe { GetOpenFileNameW(&mut value) } != 0 {
        let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        return String::from_utf16(&buffer[..end])
            .map(Some).map_err(|_| AppError::new("VALIDATION_FAILED", "源文件路径不是有效 Unicode", None));
    }
    let code = unsafe { CommDlgExtendedError() };
    if code == 0 { Ok(None) } else {
        let mut error = AppError::new("IO_ERROR", "无法打开文件选择窗口", None);
        error.details = serde_json::json!({"dialogCode":code});
        Err(error)
    }
}
#[cfg(not(windows))]
pub fn pick_file(_resource_type: &str, _owner: usize) -> AppResult<Option<String>> {
    Err(AppError::new("FORMAT_UNSUPPORTED", "本原型文件选择器仅支持 Windows", None))
}

