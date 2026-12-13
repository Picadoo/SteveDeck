use super::SECTION;

const COLORS: usize = 16;
const DATA: usize = 1 + COLORS;
const OPAQUE: u16 = 256;
pub const WORDS: usize = DATA + SECTION / 8;
const WIDE_COLORS: usize = 256;
const SLOTS: usize = WIDE_COLORS * 2;
const WIDE_DATA: usize = 1 + WIDE_COLORS;
pub const WIDE_WORDS: usize = WIDE_DATA + SECTION / 4;

pub fn pack(packet: &mut [u32; WORDS]) -> bool {
    let (header, words) = packet.split_at_mut(DATA);
    header[0] == 4 && pack_palette::<COLORS>(header, words, 4, 0)
}

pub fn pack_wide(packet: &mut [u32; WIDE_WORDS]) -> bool {
    let (header, words) = packet.split_at_mut(WIDE_DATA);
    let bits = (header[0] & 255) as usize;
    let stride = (header[0] >> 8) as usize;
    if !(5..=8).contains(&bits) || (stride != 0 && stride != 64 / bits) {
        return false;
    }
    pack_palette::<WIDE_COLORS>(&mut header[..1 + (1 << bits)], words, bits, stride)
}

fn pack_palette<const LIMIT: usize>(
    header: &mut [u32],
    words: &mut [u32],
    bits: usize,
    stride: usize,
) -> bool {
    let palette = &header[1..];
    if palette.iter().any(|entry| *entry > 0x1ffff) {
        return false;
    }
    let mut colors = [0u16; LIMIT];
    let mut first = [u16::MAX; SLOTS];
    for (index, entry) in palette.iter().enumerate() {
        let mut slot = *entry as usize % SLOTS;
        while first[slot] != u16::MAX && palette[first[slot] as usize] != *entry {
            slot = (slot + 1) % SLOTS;
        }
        if first[slot] == u16::MAX {
            first[slot] = index as u16;
        }
        colors[index] = first[slot] | ((entry >> 16) as u16 * OPAQUE);
    }
    let mut voxels = [0u16; SECTION];
    let mask = (1 << bits) - 1;
    if bits == 4 || bits == 8 {
        for (chunk, word) in voxels.chunks_exact_mut(32 / bits).zip(words.iter()) {
            for (offset, voxel) in chunk.iter_mut().enumerate() {
                *voxel = colors[((word >> (bits * offset)) & mask) as usize];
            }
        }
    } else if stride == 0 {
        for (index, voxel) in voxels.iter_mut().enumerate() {
            let bit = bits * index;
            let start = bit / 32;
            let pair = words[start] as u64 | ((words[start + 1] as u64) << 32);
            *voxel = colors[((pair >> (bit & 31)) as u32 & mask) as usize];
        }
    } else {
        for (chunk, pair) in voxels.chunks_mut(stride).zip(words.chunks_exact(2)) {
            let mut packed = pair[0] as u64 | ((pair[1] as u64) << 32);
            for voxel in chunk {
                *voxel = colors[(packed as u32 & mask) as usize];
                packed >>= bits;
            }
        }
    }
    let mut fill = voxels[0];
    for row in 1..15 {
        for depth in 1..15 {
            let start = row * 256 + depth * 16;
            for index in start + 1..start + 15 {
                let value = voxels[index];
                if value == fill || value & OPAQUE == 0 {
                    continue;
                }
                let neighbors = voxels[index - 1]
                    & voxels[index + 1]
                    & voxels[index - 16]
                    & voxels[index + 16]
                    & voxels[index - 256]
                    & voxels[index + 256];
                if neighbors & OPAQUE != 0 {
                    if fill & OPAQUE == 0 {
                        fill = value;
                    }
                    voxels[index] = fill;
                }
            }
        }
    }
    let mut ids = [u16::MAX; LIMIT];
    let mut ordered = [0u32; LIMIT];
    let mut count = 0;
    for voxel in &mut voxels {
        let source = (*voxel & 255) as usize;
        if ids[source] == u16::MAX {
            ids[source] = count as u16;
            ordered[count] = palette[source] & 0xffff;
            count += 1;
        }
        *voxel = ids[source];
    }
    header[0] = count as u32;
    header[1..=count].copy_from_slice(&ordered[..count]);
    match count {
        1 => (),
        2 => encode::<1>(&voxels, words),
        3..=4 => encode::<2>(&voxels, words),
        5..=16 => encode::<4>(&voxels, words),
        _ => encode::<8>(&voxels, words),
    }
    true
}

fn encode<const BITS: usize>(voxels: &[u16], words: &mut [u32]) {
    for (chunk, word) in voxels.chunks_exact(32 / BITS).zip(words) {
        *word = chunk.iter().enumerate().fold(0, |packed, (offset, value)| {
            packed | ((*value as u32) << (offset * BITS))
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_boundaries_and_merges_only_hidden_opaque_voxels() {
        let mut packet = [0; WORDS];
        packet[..4].copy_from_slice(&[4, 0x10001, 0x10002, 0x10001]);
        packet[DATA] = 0x12;
        packet[DATA + 34] = 0x10;
        assert!(pack(&mut packet));
        assert_eq!(&packet[..3], &[2, 1, 2]);
        assert_eq!(packet[DATA], 2);
        assert!(packet[DATA + 1..DATA + 128].iter().all(|word| *word == 0));
    }

    #[test]
    fn rejects_unknown_layouts_without_writes() {
        let mut packet = [0; WORDS];
        assert!(!pack(&mut packet));
        packet[0] = 4;
        packet[16] = 0x20000;
        let before = packet;
        assert!(!pack(&mut packet));
        assert_eq!(packet, before);
    }

    #[test]
    fn all_256_colors_and_last_index_remain_distinct() {
        let mut packet = [0; WIDE_WORDS];
        packet[0] = 8 | (8 << 8);
        for index in 0..256 {
            packet[index + 1] = index as u32 * 257;
        }
        for (index, word) in packet[WIDE_DATA..].iter_mut().enumerate() {
            *word = 0x03020100 + 0x04040404 * (index as u32 % 64);
        }
        let before = packet;
        assert!(pack_wide(&mut packet));
        assert_eq!(packet[0], 256);
        assert_eq!(packet[1..], before[1..]);
    }

    #[test]
    fn colliding_palette_entries_wrap_and_keep_first_seen_order() {
        let mut packet = [0; WIDE_WORDS];
        packet[..5].copy_from_slice(&[5, 511, 65535, 1023, 511]);
        packet[WIDE_DATA] = 3 | (2 << 5) | (1 << 10);
        assert!(pack_wide(&mut packet));
        assert_eq!(&packet[..4], &[3, 511, 1023, 65535]);
        assert_eq!(packet[WIDE_DATA], 0b100100);
    }

    #[test]
    fn invalid_wide_headers_are_rejected_without_writes() {
        for field in [0, 4, 9, 5 | (13 << 8), u32::MAX] {
            let mut packet = [0; WIDE_WORDS];
            packet[0] = field;
            let before = packet;
            assert!(!pack_wide(&mut packet));
            assert_eq!(packet, before);
        }
    }
}
