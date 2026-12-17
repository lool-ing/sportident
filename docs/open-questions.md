# Open questions about backup memory

These are the open questions about backup decoding, each with the smallest lab test that would settle it. The extracts in `tests/fixtures/backup/` record what has been seen so far. When a question is settled, change its fact in the `.expected.json` to `verified` and remove the question here.

## Memory that has wrapped around

The BSM7 in `backup-bsm7-overflow` had byte 0x3D = 01 with the backup pointer at 0x380, while "Stop if backup full" was off. The library reads from 0x100 up to the pointer, so on a memory that has wrapped it would miss the records after the pointer and would return them in the wrong order. This is [lool-ing/sportident#44](https://github.com/lool-ing/sportident/issues/44).

- **Does 0x3D = 01 mean the memory has wrapped, and where is the oldest record then?** Lab test: on a station with "Stop if backup full" off, punch or read until the pointer passes the end of memory. Then read the system data and every block, and check whether the records after the pointer are older than the ones before it.
- **What clears 0x3D?** One Config+ Apply cleared it, together with the pointer. Lab test: on a station with 0x3D = 01, read the system data before and after an Apply, and before and after an erase of the backup memory alone.
- **How big is each model's backup memory?** The library stops after 512 blocks (64 KiB), but the BSM7 returned data up to 0x1FFFF (128 KiB). Lab test: read past the last address of each model and note where the station stops answering or starts over.

## Readout stations

- **How is a readout station's backup laid out?** A BSM7 in readout mode stores whole card images, not 8-byte punches. The library does not decode them, and the extracts hold only its system data, because the images carry card holder data. Lab test: read the backup after reading one card of each type with a known content, then compare the blocks with the card readout.

## Times that Config+ shows as an error

- **Why do some punches have a time that is not a time?** Some records have bytes TH TL above 43199. Config+ 2.12.0 shows them as ErrC or ErrA, and the library gives `dateTime: null` for the same records. Some of them are punches made in the lab on 2026-12-14. Lab test: punch one card several times on a control whose clock is set and read with Config+ and the library right after. If the times are still invalid, punch with each card type separately.
- **What is the difference between ErrC and ErrA?** Lab test: as above, and note which records get which label.

## Clock

- **How far off was the clock?** One reading in `backup-bsf8-2` (−1.514 s) was taken against the clock of a virtual machine that was not synchronised, so it is unverified. Lab test: set the host clock from NTP, read the station clock three times, and note the offset and the round-trip time of each read.
