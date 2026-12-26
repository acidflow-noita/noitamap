//! Noitamap's worker-local world algorithms. Every invocation is synchronous.
//! Inputs and results live in separate, reusable buffers. JavaScript may
//! write exactly the requested length, and must re-read memory.buffer after
//! a call that can grow memory. Results expire at the next output call.
#![deny(unsafe_op_in_unsafe_fn)]

use std::cell::RefCell;

const MAX_BYTES: usize = 96 * 1024 * 1024;
thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn kernel_version() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn input_ptr(len: u32) -> u32 {
    INPUT.with(|cell| {
        let mut buf = cell.borrow_mut();
        let len = len as usize;
        if len == 0 || len > MAX_BYTES {
            buf.clear();
            return 0;
        }
        let extra = len.saturating_sub(buf.len());
        if buf.try_reserve_exact(extra).is_err() {
            buf.clear();
            return 0;
        }
        buf.resize(len, 0);
        buf.as_mut_ptr() as u32
    })
}

#[no_mangle]
pub extern "C" fn output_ptr() -> u32 {
    OUTPUT.with(|cell| cell.borrow().as_ptr() as u32)
}

#[no_mangle]
pub extern "C" fn output_len() -> u32 {
    OUTPUT.with(|cell| cell.borrow().len() as u32)
}

fn with_input(read: impl FnOnce(&[u8]) -> u32) -> u32 {
    INPUT.with(|cell| read(&cell.borrow()))
}

fn with_output(write: impl FnOnce(&mut Vec<u8>) -> u32) -> u32 {
    OUTPUT.with(|cell| {
        let mut buf = cell.borrow_mut();
        buf.clear();
        let status = write(&mut buf);
        if status == 0 || buf.len() > MAX_BYTES {
            buf.clear();
            return 0;
        }
        let padded = buf.len().next_multiple_of(4);
        buf.resize(padded, 0);
        status
    })
}

mod atlas;
mod biome;
mod cave_walk;
mod chunk_edges;
mod clipping;
mod enemies;
mod lattice;
mod lukki;
mod lukki_contact;
mod marker_bounds;
mod material_grid;
mod nolla;
mod pyramid;
mod scene_bands;
mod scene_paint;
mod spawn_projection;
mod trap_mounts;
mod wang;
mod wang_scan;
