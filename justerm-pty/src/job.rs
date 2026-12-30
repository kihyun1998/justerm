//! The Windows job object that holds a child and what it starts, for
//! [`Options::windows_job`](crate::Options::windows_job).

use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr;

use portable_pty::Child;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject,
};

/// The exit code `portable-pty` ends a child with, so both ways of ending one report the same.
const TERMINATED: u32 = 1;

pub(crate) struct Job(OwnedHandle);

impl Job {
    /// A job with `child` in it, or `None` where Windows refuses to make one or to put the child in
    /// it. It carries no limit, and must not: `docs/map/territory/pty.md`.
    pub(crate) fn holding(child: &dyn Child) -> Option<Self> {
        let process = child.as_raw_handle()?;
        // SAFETY: null asks for the default security attributes and for a job with no name.
        let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if job.is_null() {
            return None;
        }
        // SAFETY: the handle was just made, and nothing else owns it.
        let job = unsafe { OwnedHandle::from_raw_handle(job) };
        // SAFETY: `job` and `child` own the two handles, and both outlive the call.
        let assigned = unsafe { AssignProcessToJobObject(job.as_raw_handle(), process) };
        (assigned != 0).then_some(Job(job))
    }

    /// End every process in the job, and say whether Windows did.
    pub(crate) fn terminate(&self) -> bool {
        // SAFETY: `self` owns the handle.
        unsafe { TerminateJobObject(self.0.as_raw_handle(), TERMINATED) != 0 }
    }
}
