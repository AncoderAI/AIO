use std::{ffi::c_void, ptr, slice, sync::Mutex};
use windows_sys::{
    core::{GUID, HRESULT},
    Win32::{
        Foundation::HWND,
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED,
        },
    },
};

const FILE_OPEN_DIALOG: GUID = GUID::from_u128(0xdc1c5a9c_e88a_4dde_a5a1_60f82a20aef7);
const FILE_DIALOG: GUID = GUID::from_u128(0x42f85136_db7e_439c_85f1_e4075d135fc8);
const PICK_FOLDERS: u32 = 0x20;
const FORCE_FILE_SYSTEM: u32 = 0x40;
const PATH_MUST_EXIST: u32 = 0x800;
const FILE_SYSTEM_PATH: u32 = 0x80058000;
const CANCELLED: HRESULT = 0x800704c7_u32 as HRESULT;
static OPEN: Mutex<()> = Mutex::new(());

// Native COM vtable order, including inherited IUnknown and IModalWindow slots.
#[repr(C)]
struct FileDialog {
    unknown: Unknown,
    show: unsafe extern "system" fn(*mut c_void, HWND) -> HRESULT,
    file_types_and_events: [usize; 5],
    set_options: unsafe extern "system" fn(*mut c_void, u32) -> HRESULT,
    get_options: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT,
    folder_and_filename: [usize; 6],
    set_title: unsafe extern "system" fn(*mut c_void, *const u16) -> HRESULT,
    button_and_filename_labels: [usize; 2],
    get_result: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT,
}

#[repr(C)]
struct ShellItem {
    unknown: Unknown,
    bind_and_parent: [usize; 2],
    get_display_name: unsafe extern "system" fn(*mut c_void, u32, *mut *mut u16) -> HRESULT,
}

#[repr(C)]
struct Unknown {
    query_and_add_ref: [usize; 2],
    release: unsafe extern "system" fn(*mut c_void) -> u32,
}

struct ComObject(*mut c_void);

impl ComObject {
    unsafe fn vtable<T>(&self) -> &T {
        &**self.0.cast::<*const T>()
    }
}

impl Drop for ComObject {
    fn drop(&mut self) {
        unsafe { (self.vtable::<Unknown>().release)(self.0) };
    }
}

struct ComApartment;

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn check(result: HRESULT) -> Result<(), String> {
    if result < 0 {
        return Err(format!("The project folder dialog failed ({result:#010x})"));
    }
    Ok(())
}

pub fn pick(owner: HWND) -> Result<Option<String>, String> {
    let Ok(_open) = OPEN.try_lock() else {
        return Ok(None);
    };
    unsafe {
        check(CoInitializeEx(ptr::null(), COINIT_APARTMENTTHREADED as u32))?;
        let _apartment = ComApartment;
        let mut dialog = ptr::null_mut();
        check(CoCreateInstance(
            &FILE_OPEN_DIALOG,
            ptr::null_mut(),
            CLSCTX_INPROC_SERVER,
            &FILE_DIALOG,
            &mut dialog,
        ))?;
        let dialog = ComObject(dialog);
        let methods = dialog.vtable::<FileDialog>();
        let mut options = 0;
        check((methods.get_options)(dialog.0, &mut options))?;
        check((methods.set_options)(
            dialog.0,
            options | PICK_FOLDERS | FORCE_FILE_SYSTEM | PATH_MUST_EXIST,
        ))?;
        let title: Vec<u16> = "Select Project Root\0".encode_utf16().collect();
        check((methods.set_title)(dialog.0, title.as_ptr()))?;
        let choice = (methods.show)(dialog.0, owner);
        if choice == CANCELLED {
            return Ok(None);
        }
        check(choice)?;
        let mut item = ptr::null_mut();
        check((methods.get_result)(dialog.0, &mut item))?;
        let item = ComObject(item);
        let mut path = ptr::null_mut();
        check((item.vtable::<ShellItem>().get_display_name)(
            item.0,
            FILE_SYSTEM_PATH,
            &mut path,
        ))?;
        let len = (0..).find(|&index| *path.add(index) == 0).unwrap();
        let result = String::from_utf16(slice::from_raw_parts(path, len));
        CoTaskMemFree(path.cast());
        result.map(Some).map_err(|err| err.to_string())
    }
}
