use flate2::{Compress, Compression, FlushCompress, Status};
use std::cell::RefCell;

const MAX_INPUT: usize = 512 * 1024;

thread_local! {
    static CODEC: RefCell<Compress> = RefCell::new(Compress::new(Compression::new(6), false));
}

pub fn compress(packet: &mut [u8]) -> bool {
    if packet.len() < 8 || packet.len() > 8 + MAX_INPUT * 2 + 1024 {
        return false;
    }
    let (header, payload) = packet.split_at_mut(8);
    let used = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
    if !(12..=MAX_INPUT).contains(&used) || payload.len() < used * 2 + 1024 {
        return false;
    }
    let (raw, output) = payload.split_at_mut(used);
    CODEC.with(|cell| {
        let Ok(mut codec) = cell.try_borrow_mut() else {
            return false;
        };
        codec.reset();
        if !matches!(
            codec.compress(raw, output, FlushCompress::Finish),
            Ok(Status::StreamEnd)
        ) || codec.total_in() != used as u64
            || codec.total_out() > output.len() as u64
        {
            return false;
        }
        header[4..].copy_from_slice(&(codec.total_out() as u32).to_le_bytes());
        true
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::DeflateDecoder;
    use std::io::Read;

    #[test]
    fn independent_streams_even_after_large_packets() {
        let mut seed = 20261213u32;
        for size in [12, 65536, 65537, MAX_INPUT, 13] {
            let mut packet = vec![0; 8 + size * 2 + 1024];
            packet[..4].copy_from_slice(&(size as u32).to_le_bytes());
            for byte in &mut packet[8..8 + size] {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                *byte = (seed >> 24) as u8;
            }
            let original = packet[8..8 + size].to_vec();
            assert!(compress(&mut packet));
            let written = u32::from_le_bytes(packet[4..8].try_into().unwrap()) as usize;
            let mut decoded = Vec::new();
            DeflateDecoder::new(&packet[8 + size..8 + size + written])
                .read_to_end(&mut decoded)
                .unwrap();
            assert_eq!(original, decoded);
            assert_eq!(original, packet[8..8 + size]);
        }
    }

    #[test]
    fn rejects_invalid_lengths_without_writes() {
        for size in [0u32, 11, 13, u32::MAX] {
            let mut packet = [0; 8 + 12 * 2 + 1024];
            packet[..4].copy_from_slice(&size.to_le_bytes());
            let before = packet;
            assert!(!compress(&mut packet));
            assert_eq!(before, packet);
        }
        assert!(!compress(&mut [0; 7]));
    }
}
