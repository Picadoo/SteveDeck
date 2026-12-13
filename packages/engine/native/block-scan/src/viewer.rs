use super::SECTION;

const COLORS: usize = 16;
const DATA: usize = 1 + COLORS;
const OPAQUE: u8 = 16;
pub const WORDS: usize = DATA + SECTION / 8;

pub fn pack(packet: &mut [u32; WORDS]) -> bool {
    let (header, words) = packet.split_at_mut(DATA);
    let palette = &header[1..];
    if header[0] != 4 || palette.iter().any(|entry| *entry > 0x1ffff) {
        return false;
    }
    let mut colors = [0u8; COLORS];
    for (index, entry) in palette.iter().enumerate() {
        let canonical = palette[..index]
            .iter()
            .position(|other| other == entry)
            .unwrap_or(index);
        colors[index] = canonical as u8 | ((entry >> 16) as u8 * OPAQUE);
    }
    let mut voxels = [0u8; SECTION];
    for (chunk, word) in voxels.chunks_exact_mut(8).zip(words.iter()) {
        for (offset, voxel) in chunk.iter_mut().enumerate() {
            *voxel = colors[((word >> (4 * offset)) & 15) as usize];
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
    let mut ids = [u8::MAX; COLORS];
    let mut ordered = [0u32; COLORS];
    let mut count = 0;
    for voxel in &mut voxels {
        let source = (*voxel & 15) as usize;
        if ids[source] == u8::MAX {
            ids[source] = count as u8;
            ordered[count] = palette[source] & 0xffff;
            count += 1;
        }
        *voxel = ids[source];
    }
    header[0] = count as u32;
    header[1..].copy_from_slice(&ordered);
    match count {
        1 => (),
        2 => encode::<1>(&voxels, words),
        3..=4 => encode::<2>(&voxels, words),
        _ => encode::<4>(&voxels, words),
    }
    true
}

fn encode<const BITS: usize>(voxels: &[u8], words: &mut [u32]) {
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
}
