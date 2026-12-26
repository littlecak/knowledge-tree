#[cfg(feature = "desktop")]
pub mod desktop;
pub mod error;
mod index;
mod journal;
mod managed;
pub mod models;
mod permission;
pub mod storage;

mod conflict;
pub mod document;

#[cfg(feature = "desktop")]
pub mod file_picker;
pub mod resource;

#[cfg(any(feature = "desktop", test))]
mod registry;

pub mod sync;

pub mod watcher;
